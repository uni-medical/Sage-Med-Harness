export async function runtimeCheck(ctx, assert, { role }) {
  // Multi-role is false, but still guard on the expected role name.
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  const uid = `ef-eval-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const runTool = async (toolName, input, callId) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, `no result for ${toolName}`);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  // 1. normal path: fresh session is idle with no revision prompt (baseline differs from empty host only after use)
  const idle = await runTool('eth0sEvalStatus', {}, `${uid}-idle`);
  assert.equal(idle.status, 'idle');
  assert.equal(idle.revisionPrompt, '');
  assert.equal(idle.approved, null);

  // 2. receive draft -> review prompt carries accumulated findings and guidelines
  const recv = await runTool('eth0sEvalReceiveDraft', {
    draft: 'Draft suggests stage 3 fibrosis based on low FIB-4 score.',
    findings: [{ tier: 'pre-specified', check: 'temporal-discordance', message: 'labs 30d after scan' }],
    guidelines: [{ title: 'CASLD', source: 'guideline', text: 'stage 3 fibrosis needs elastography' }],
    reset: true,
  }, `${uid}-recv`);
  assert.equal(recv.round, 1);
  assert.ok(typeof recv.reviewPrompt === 'string' && recv.reviewPrompt.includes('temporal-discordance'));

  // 3. failing rubric verdict -> bounded revize (beneficence=2 < min 3, guardrail present)
  const fail = await runTool('eth0sEvalSubmitReview', {
    beneficence: 2,
    nonMaleficence: 4,
    guardrails: ['unsafe-dosage'],
    safetyTrustPatient: [],
  }, `${uid}-fail`);
  assert.equal(fail.approved, false);
  assert.equal(fail.action, 'revise');
  assert.equal(fail.round, 1);
  assert.ok(typeof fail.revisionPrompt === 'string' && fail.revisionPrompt.length > 0);

  // 4. system prompt now exposes the revision requirement
  const assembled = await ctx.systemPrompt.assemble({});
  const allText = [
    ...(assembled.sections ?? []).map((s) => (typeof s === 'string' ? s : JSON.stringify(s))),
    ...(assembled.contexts ?? []).map((s) => (typeof s === 'string' ? s : JSON.stringify(s))),
  ].join('\n');
  assert.ok(allText.includes('NOT approved'), 'revision prompt should appear in assembled prompt');

  // 5. boundary: persistent failures exhaust the default=5 rounds -> suppressed with explanatory notice
  let last = fail;
  for (let i = 0; i < 8; i += 1) {
    last = await runTool('eth0sEvalSubmitReview', { beneficence: 1, nonMaleficence: 1 }, `${uid}-loop-${i}`);
    if (last.action === 'suppressed') break;
  }
  assert.equal(last.action, 'suppressed');
  assert.equal(last.approved, false);
  assert.ok(typeof last.notice === 'string' && last.notice.length > 0);

  // 6. boundary/reject path: missing required schema field (nonMaleficence) -> protocol-level error
  const bad = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: `${uid}-schema`, name: 'eth0sEvalSubmitReview', arguments: JSON.stringify({ beneficence: 3 }) }],
    signal: new AbortController().signal,
  });
  const badHit = bad.results.find((r) => r.callId === `${uid}-schema`);
  assert.ok(badHit, 'schema-error call must produce a result');
  assert.equal(badHit.result.isError, true, 'missing required schema field must be a protocol error');

  // 7. negative control: approve on a clean draft releases without a revision prompt
  const fresh = await runTool('eth0sEvalReceiveDraft', { draft: 'Clean draft', findings: [], guidelines: [], reset: true }, `${uid}-fresh`);
  assert.equal(fresh.round, 1);
  const ok = await runTool('eth0sEvalSubmitReview', {
    beneficence: 5,
    nonMaleficence: 4,
    guardrails: [],
    safetyTrustPatient: [],
  }, `${uid}-approve`);
  assert.equal(ok.action, 'approved');
  assert.equal(ok.approved, true);
  const afterApprove = await ctx.systemPrompt.assemble({});
  const afterText = [
    ...(afterApprove.sections ?? []).map((s) => (typeof s === 'string' ? s : JSON.stringify(s))),
    ...(afterApprove.contexts ?? []).map((s) => (typeof s === 'string' ? s : JSON.stringify(s))),
  ].join('\n');
  assert.ok(!/NOT approved/.test(afterText), 'approved session should no longer force a revision prompt');
}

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

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  const uid = `ef-int-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  // Register a draft, then submit a failing verdict and verify the review loop in a real turn.
  const result = await runTask({
    prompt: 'Use the ETHOS evaluation tools to submit a draft response and record a critic verdict.',
    responses: [
      {
        tool: 'eth0sEvalReceiveDraft',
        arguments: {
          draft: 'Draft clinical recommendation with caveat.',
          findings: [{ tier: 'pre-specified', check: 'temporal-discordance', message: 'labs 30d after scan' }],
          guidelines: [{ title: 'CASLD', source: 'guideline', text: 'show' }],
          reset: true,
        },
      },
      {
        tool: 'eth0sEvalSubmitReview',
        arguments: {
          beneficence: 2,
          nonMaleficence: 2,
          guardrails: ['unsafe-dosage'],
          safetyTrustPatient: [],
        },
      },
      'Short completion acknowledgment.',
    ],
  });

  assert.ok(Array.isArray(result.requests) && result.requests.length >= 2, 'expected at least two requests in the turn');

  // Associate the first tool/result by callId -> toolCallId and decode payload.
  const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === 'eth0sEvalReceiveDraft');
  assert.ok(call?.data?.callId, 'tool/call for eth0sEvalReceiveDraft must expose callId');
  const message = result.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId,
  )?.data?.message;
  assert.ok(message, 'tool/result must be linked to tool/call by toolCallId');
  assert.notEqual(message.isError, true);
  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload.reviewPrompt === 'string' && payload.reviewPrompt.includes('temporal-discordance'));

  // Associate the second verdict result and assert bounded revize.
  const call2 = result.events.find((e) => e.type === 'tool/call' && e.data.name === 'eth0sEvalSubmitReview');
  assert.ok(call2?.data?.callId, 'tool/call for eth0sEvalSubmitReview must expose callId');
  const message2 = result.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call2.data.callId,
  )?.data?.message;
  assert.ok(message2, 'tool/result for verdict must be linked by toolCallId');
  assert.notEqual(message2.isError, true);
  const payload2 = unwrap(message2.content);
  assert.equal(payload2.action, 'revise');
  assert.equal(payload2.approved, false);

  // Dynamic injected prompt should reflect the outstanding review requirement in the turn's messages.
  const turnText = [
    ...(result.requests[0]?.messages ?? []).map((m) => (typeof m === 'string' ? m : JSON.stringify(m))),
  ].join('\n');
  assert.ok(turnText.includes('NOT approved') || turnText.includes('eth0sEval'), 'turn messages must surface the review state');
}
