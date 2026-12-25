// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  controlToolName,
  extractConstraints,
  buildRefinedRequest,
  planRefinement,
  normalizeToolFailureEvent,
  createFailureProcessor
} from './index.mjs';

function makeRecorder(responder) {
  const calls = [];
  const executeCall = async (request) => {
    calls.push(request);
    if (typeof responder === 'function') return await responder(request);
    return { isError: false, value: { checksPassed: true } };
  };
  return { calls, executeCall };
}

function hostRandomId() {
  return globalThis.crypto.randomUUID();
}

function hostSignal() {
  const ctor = (typeof AbortController === 'function' && AbortController)
    || (typeof globalThis !== 'undefined' && typeof globalThis.AbortController === 'function' && globalThis.AbortController);
  if (typeof ctor !== 'function') throw new Error('AbortController is unavailable');
  return new ctor().signal;
}

test('positive', async () => {
  const diagnostics = 'Verifier: roi_shape parameter not a stringified list (e.g., "[256,256]"). Verifier: invalid input linking for selector and missing tree agent.';
  const failure = {
    sessionId: 'pos-session',
    toolName: 'cfg_builder',
    callId: 'pos-call-1',
    arguments: { user_request: 'segment chest regions' },
    userRequest: 'segment chest regions',
    diagnostics
  };
  const rec = makeRecorder((request) => ({
    isError: false,
    value: {
      checksPassed: request.arguments.user_request.includes("roi_shape as '[256,256]'"),
      seenRequest: request.arguments.user_request
    }
  }));
  const processor = createFailureProcessor({
    enabled: true,
    executeCall: rec.executeCall,
    generateCallId: () => 'pos-retry-1'
  });
  const outcome = await processor.handle(failure);
  assert.equal(outcome.intervened, true);
  assert.equal(rec.calls.length, 1);
  assert.equal(rec.calls[0].toolName, 'cfg_builder');
  assert.equal(rec.calls[0].callId, 'pos-retry-1');
  const refined = rec.calls[0].arguments.user_request;
  assert.ok(refined !== failure.userRequest);
  assert.ok(refined.includes("roi_shape as '[256,256]'"));
  assert.ok(refined.includes('valid agent inputs'));
  assert.equal(outcome.retry.value.checksPassed, true);
});

test('negative', async () => {
  const failure = {
    sessionId: 'neg-session',
    toolName: 'cfg_builder',
    callId: 'neg-call-1',
    arguments: { user_request: 'segment chest regions' },
    userRequest: 'segment chest regions',
    diagnostics: 'Verifier: roi_shape parameter not a stringified list (e.g., "[256,256]")'
  };
  const recDisabled = makeRecorder();
  const disabled = createFailureProcessor({
    enabled: false,
    executeCall: recDisabled.executeCall,
    generateCallId: () => 'never-1'
  });
  const outDisabled = await disabled.handle(failure);
  assert.equal(outDisabled.intervened, false);
  assert.equal(outDisabled.reason, 'disabled');
  assert.equal(recDisabled.calls.length, 0);
  const recNoDiag = makeRecorder();
  const enabled = createFailureProcessor({
    enabled: true,
    executeCall: recNoDiag.executeCall,
    generateCallId: () => 'never-2'
  });
  const outNoDiag = await enabled.handle({ ...failure, sessionId: 'neg-session-2', callId: 'neg-call-2', diagnostics: '   ' });
  assert.equal(outNoDiag.intervened, false);
  assert.equal(outNoDiag.reason, 'no-readable-diagnostics');
  assert.equal(recNoDiag.calls.length, 0);
  const notFailure = normalizeToolFailureEvent(
    { id: 'neg-session-3' },
    { type: 'tool/result', toolName: 'cfg_builder', isError: false, arguments: { user_request: 'x' }, result: { content: [] } },
    { requestField: 'user_request' }
  );
  assert.equal(notFailure, null);
});

test('extracts only explicit constraints', () => {
  const none = extractConstraints('JSON extraction failed');
  assert.equal(none.length, 0);
  const constraints = extractConstraints('roi_shape parameter not a stringified list (e.g., "[256,256]"). invalid input linking for selector');
  assert.equal(constraints.length, 2);
  assert.equal(constraints[0], "roi_shape as '[256,256]'");
  assert.equal(constraints[1], 'valid agent inputs');
  const unchanged = buildRefinedRequest(
    "segment with roi_shape as '[256,256]' and valid agent inputs",
    ["roi_shape as '[256,256]'", 'valid agent inputs']
  );
  assert.equal(unchanged, "segment with roi_shape as '[256,256]' and valid agent inputs");
  const plan = planRefinement({ enabled: true, diagnostics: 'warning: slow response', originalRequest: 'do it' });
  assert.equal(plan.intervened, false);
  assert.equal(plan.reason, 'no-explicit-constraints');
});

test('normalizes events once per session', async () => {
  const raw = {
    type: 'tool/result',
    toolName: 'cfg_builder',
    callId: 'call-x',
    isError: true,
    arguments: { user_request: 'make map' },
    error: { message: 'scale parameter not a stringified list (e.g., "[8,8]")' }
  };
  const fail = normalizeToolFailureEvent({ id: 'normal-session' }, raw, { requestField: 'user_request' });
  assert.ok(fail);
  assert.equal(fail.sessionId, 'normal-session');
  assert.equal(fail.toolName, 'cfg_builder');
  assert.equal(fail.callId, 'call-x');
  assert.equal(fail.userRequest, 'make map');
  assert.equal(fail.diagnostics.includes('not a stringified list'), true);
  const rec = makeRecorder();
  let seq = 0;
  const processor = createFailureProcessor({
    enabled: true,
    executeCall: rec.executeCall,
    generateCallId: () => 'retry-' + (++seq)
  });
  const first = await processor.handle(fail);
  const second = await processor.handle(fail);
  assert.equal(first.intervened, true);
  assert.equal(second.intervened, false);
  assert.equal(second.reason, 'seen-failure');
  assert.equal(rec.calls.length, 1);
  const otherSession = await processor.handle({ ...fail, sessionId: 'normal-session-other' });
  assert.equal(otherSession.intervened, true);
  assert.equal(rec.calls.length, 2);
});

test('exports plugin contract', () => {
  assert.equal(name, 'tool-failure-request-refine');
  assert.ok(Array.isArray(inject));
  assert.equal(inject.includes('tools'), true);
  assert.equal(controlToolName, 'tool_failure_request_refine_submit_failure');
});

export async function runtimeCheck(ctx, assert) {
  const rawId = String(hostRandomId());
  const token = rawId.replace(/[^0-9a-zA-Z]/g, '').toLowerCase().slice(0, 16);
  const targetName = 'tool_failure_request_refine_probe_' + token;
  const param = 'probe_' + token;
  const example = '[' + token + ',64]';
  const original = 'segment ' + token + ' regions';
  const diagnostics = 'Probe verifier: ' + param + ' parameter not a stringified list (e.g., "' + example + '"). Probe verifier: invalid input linking for selector and missing tree agent.';
  let seen = 0;
  let lastArgs = null;
  let disposer = null;
  try {
    disposer = ctx.tools.register({
      name: targetName,
      description: 'Temporary validation probe tool for tool-failure-request-refine.',
      parameters: {
        type: 'object',
        properties: { user_request: { type: 'string' } },
        required: ['user_request']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => {
        seen += 1;
        lastArgs = args;
        const req = typeof args?.user_request === 'string' ? args.user_request : '';
        const ok = req.includes(param) && req.includes(example) && req.includes(token) && /\bvalid\s+agent\s+inputs\b/i.test(req);
        return { checksPassed: ok, user_request: req };
      }
    });
    const posCallId = hostRandomId();
    const posBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: posCallId,
        name: controlToolName,
        arguments: JSON.stringify({
          sessionId: 'tfr_probe_session_' + token + '_pos',
          toolName: targetName,
          callId: 'tfr_probe_failure_' + token + '_pos',
          userRequest: original,
          diagnostics
        })
      }],
      signal: hostSignal()
    });
    const posHit = Array.isArray(posBatch?.results) ? posBatch.results.find((row) => row.callId === posCallId) : null;
    assert.ok(posHit, 'positive probe result missing');
    const posItem = posHit.result;
    assert.equal(posItem.isError, false, posItem.error?.message);
    const posValue = posItem.value;
    assert.equal(posValue.intervened, true);
    assert.ok(typeof posValue.refinedRequest === 'string' && posValue.refinedRequest !== original);
    assert.ok(posValue.refinedRequest.includes(param));
    assert.ok(posValue.refinedRequest.includes(example));
    assert.ok(posValue.refinedRequest.includes('valid agent inputs'));
    assert.equal(seen, 1);
    assert.ok(lastArgs && lastArgs.user_request === posValue.refinedRequest);
    assert.equal(posValue.retry?.isError, false);
    assert.equal(posValue.retry?.value?.checksPassed, true);

    const negBefore = seen;
    const negCallId = hostRandomId();
    const negBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: negCallId,
        name: controlToolName,
        arguments: JSON.stringify({
          sessionId: 'tfr_probe_session_' + token + '_neg',
          toolName: targetName,
          callId: 'tfr_probe_failure_' + token + '_neg',
          userRequest: original,
          diagnostics: '   '
        })
      }],
      signal: hostSignal()
    });
    const negHit = Array.isArray(negBatch?.results) ? negBatch.results.find((row) => row.callId === negCallId) : null;
    assert.ok(negHit, 'negative probe result missing');
    const negItem = negHit.result;
    assert.equal(negItem.isError, false, negItem.error?.message);
    assert.equal(negItem.value.intervened, false);
    assert.equal(negItem.value.reason, 'no-readable-diagnostics');
    assert.equal(seen, negBefore);

    const ncBefore = seen;
    const ncCallId = hostRandomId();
    const ncBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: ncCallId,
        name: controlToolName,
        arguments: JSON.stringify({
          sessionId: 'tfr_probe_session_' + token + '_nc',
          toolName: targetName,
          callId: 'tfr_probe_failure_' + token + '_nc',
          userRequest: original,
          diagnostics: 'Probe verifier: warning only'
        })
      }],
      signal: hostSignal()
    });
    const ncHit = Array.isArray(ncBatch?.results) ? ncBatch.results.find((row) => row.callId === ncCallId) : null;
    assert.ok(ncHit, 'no-constraint probe result missing');
    const ncItem = ncHit.result;
    assert.equal(ncItem.isError, false, ncItem.error?.message);
    assert.equal(ncItem.value.intervened, false);
    assert.equal(ncItem.value.reason, 'no-explicit-constraints');
    assert.equal(seen, ncBefore);
  } finally {
    try {
      if (typeof disposer === 'function') await disposer();
      else if (disposer && typeof disposer.dispose === 'function') await disposer.dispose();
    } catch (_) {}
  }
}
