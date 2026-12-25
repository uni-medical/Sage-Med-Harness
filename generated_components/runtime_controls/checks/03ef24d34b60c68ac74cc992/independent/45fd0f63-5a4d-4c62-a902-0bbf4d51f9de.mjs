export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'evaluationFeedback') {
    const sid = 'ef-rt-' + Math.random().toString(36).slice(2, 10);
    const stepId = 'ef-step-' + Math.random().toString(36).slice(2, 10);

    assert.ok(Array.isArray(ctx.tools.definitions()), 'tools.definitions() must return array');
    const defs = ctx.tools.definitions();
    const hasTool = defs.some(d => d && d.name === 'evalFeedbackReview');
    assert.ok(hasTool, 'evalFeedbackReview tool not registered');

    const svc = await ctx.reflect.get('evalFed');
    assert.ok(svc, 'evalFed service not provided');

    try {
      // tool path: record fail round (assertive claim w/o evidence)
      const callId = 'ef-call-' + Math.random().toString(36).slice(2, 10);
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId,
          name: 'evalFeedbackReview',
          arguments: JSON.stringify({
            sessionId: sid,
            action: 'record',
            stepId,
            agentId: 'scientist-A',
            output: 'The response is significant and indicates treatment effect.',
            toolResults: [],
          }),
        }],
        signal: new AbortController().signal,
      });
      const hit = batch.results.find(r => r.callId === callId);
      assert.ok(hit);
      const item = hit.result;
      assert.equal(item.isError, false, item.error?.message);
      assert.equal(item.value.passed, false);
      assert.equal(item.value.verdict, 'fail');
      assert.ok(Array.isArray(item.value.gaps));
      const sorted = [...item.value.gaps].map(g => g.code).sort();
      assert.equal(sorted[0], 'evidenceStrength');
      assert.equal(item.value.feedback.action, 're-delegate');
      assert.equal(item.value.feedback.toStepId, stepId);

      // service path: gate blocked
      const g = svc.gate(sid, stepId);
      assert.equal(g.blocked, true);
      assert.equal(g.reason, 'fail');

      // pass path after evidence supplied: record second round with tool result
      const callId2 = 'ef-call-' + Math.random().toString(36).slice(2, 10);
      const batch2 = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId2,
          name: 'evalFeedbackReview',
          arguments: JSON.stringify({
            sessionId: sid,
            action: 'record',
            stepId,
            agentId: 'scientist-A',
            output: 'The response is significant and indicates treatment effect.',
            toolResults: [{ isError: false, name: 'pubmed' }],
          }),
        }],
        signal: new AbortController().signal,
      });
      const hit2 = batch2.results.find(r => r.callId === callId2);
      assert.ok(hit2);
      const item2 = hit2.result;
      assert.equal(item2.isError, false, item2.error?.message);
      assert.equal(item2.value.passed, true);
      assert.equal(item2.value.verdict, 'pass');
      assert.equal(item2.value.gaps.length, 0);

      const g2 = svc.gate(sid, stepId);
      assert.equal(g2.blocked, false);
      assert.equal(g2.reason, 'pass');

      const snap = svc.getState(sid);
      assert.equal(snap.rounds, 2);
      assert.equal(snap.verdict, 'pass');

      // boundary path: empty output fails responsiveness & thoroughness
      const callId3 = 'ef-call-' + Math.random().toString(36).slice(2, 10);
      const sid3 = 'ef-rt-' + Math.random().toString(36).slice(2, 10);
      const batch3 = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId3,
          name: 'evalFeedbackReview',
          arguments: JSON.stringify({ sessionId: sid3, action: 'record', stepId: 'step-empty', output: '', toolResults: [{ isError: false }] }),
        }],
        signal: new AbortController().signal,
      });
      const hit3 = batch3.results.find(r => r.callId === callId3);
      assert.ok(hit3);
      assert.equal(hit3.result.isError, false);
      assert.equal(hit3.result.value.passed, false);
      const codes3 = [...hit3.result.value.gaps].map(g => g.code).sort();
      assert.equal(codes3.includes('responsiveness'), true);
      assert.equal(codes3.includes('thoroughness'), true);

      // invalid schema path: missing action
      const callId4 = 'ef-call-' + Math.random().toString(36).slice(2, 10);
      const batch4 = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId4,
          name: 'evalFeedbackReview',
          arguments: JSON.stringify({ sessionId: sid, output: 'x' }),
        }],
        signal: new AbortController().signal,
      });
      const hit4 = batch4.results.find(r => r.callId === callId4);
      assert.ok(hit4);
      assert.equal(hit4.result.isError, true);

      // clear via service
      svc.clear(sid);
      assert.equal(svc.get(sid), null);
    } finally {
      if (svc && typeof svc.clear === 'function') svc.clear(sid);
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

function _unwrap(raw) {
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

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'evaluationFeedback') {
    const sid = 'ef-it-' + Math.random().toString(36).slice(2, 10);
    const stepId = 'ef-itstep-' + Math.random().toString(36).slice(2, 10);

    const result = await runTask({
      prompt: 'Evaluate a candidate scientist-step output for a review round and record the verdict.',
      responses: [
        {
          tool: 'evalFeedbackReview',
          arguments: {
            sessionId: sid,
            action: 'record',
            stepId,
            agentId: 'scientist-A',
            output: 'The response is significant and indicates treatment effect.',
            toolResults: [],
          },
        },
        'Review round recorded; verdict is fail with an evidenceStrength gap and a re-delegate recommendation.',
      ],
    });
    assert.ok(Array.isArray(result.requests));
    assert.equal(result.requests.length >= 2, true);

    const call = result.events.find(e => e.type === 'tool/call' && e.data.name === 'evalFeedbackReview');
    assert.ok(call?.data?.callId);
    const message = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message);
    assert.notEqual(message.isError, true);
    const payload = _unwrap(message.content);
    assert.equal(payload.passed, false);
    assert.equal(payload.verdict, 'fail');
    assert.equal(payload.feedback.action, 're-delegate');

    // service read-back after real turn
    const svc = await ctx.reflect.get('evalFed');
    assert.ok(svc);
    const snap = svc.getState(sid);
    assert.equal(snap.verdict, 'fail');
    const gate = svc.gate(sid, stepId);
    assert.equal(gate.blocked, true);
    svc.clear(sid);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
