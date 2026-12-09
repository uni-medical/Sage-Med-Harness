// LOCKED: true
// Independent acceptance for the EDV evaluation-feedback Entry.
// No imports from the installed plugin source, no fake ctx: every assertion
// below reads the service the real plugin registered in this Profile and, for
// the event path, a real Session created by the host.

const SERVICE = 'cxrEdvValidator';
const ALL_OK = { visible: true, unambiguous: true, noContradiction: true, sufficient: true };

function claim(over = {}) {
  return {
    tool: 'MedGemma',
    conclusion: 'Pneumonia',
    supportiveEvidence: [],
    refutingEvidence: [],
    criteria: { ...ALL_OK },
    ...over,
  };
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function messageTexts(messages) {
  return (messages || [])
    .map((message) => resultText(message && message.content))
    .join('\n');
}

function toolSchemaProperties(schema) {
  const params = (schema && (schema.parameters || schema.inputSchema)) || {};
  return params.properties || {};
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(typeof entryId, 'string', 'runtimeCheck needs the real entry id');
  assert.ok(entryId.length > 0, 'entry id must not be empty');
  assert.equal(role, 'evaluationFeedback', 'this Entry declares the evaluationFeedback role');

  assert.ok(ctx && typeof ctx.reflect?.get === 'function', 'real host reflection must be available');
  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc, 'the installed plugin must register the declared evaluation service ' + SERVICE);
  for (const method of ['validate', 'validateBatch', 'stats', 'recent', 'onValidation']) {
    assert.equal(typeof svc[method], 'function', SERVICE + '.' + method + ' must be callable');
  }

  const observed = [];
  const off = svc.onValidation((batch) => observed.push(batch));

  // --- 1. Four visibility criteria and the High/Medium/Low decision table ---
  const high = svc.validate(claim({
    tool: '  LLaVA-Rad  ',
    conclusion: '  No focal consolidation  ',
    supportiveEvidence: ['  clear lung fields  ', 'sharp costophrenic angles'],
  }));
  assert.equal(high.confidence, 'High');
  assert.equal(high.action, 'accept');
  assert.equal(high.usableDownstream, true);
  assert.deepEqual(high.criteriaFailed, []);
  assert.equal(high.conclusion, 'No focal consolidation', 'conclusion must be normalized (trimmed)');
  assert.equal(high.tool, 'LLaVA-Rad', 'tool name must be normalized (trimmed)');
  assert.deepEqual(high.supportiveEvidence, ['clear lung fields', 'sharp costophrenic angles']);
  assert.deepEqual(high.criteriaMet, ['visible', 'unambiguous', 'noContradiction', 'sufficient']);

  const mediumCautious = svc.validate(claim({ conclusion: 'Pneumonia', supportiveEvidence: ['right upper lobe opacity'] }));
  assert.equal(mediumCautious.confidence, 'Medium');
  assert.equal(mediumCautious.action, 'cautious');
  assert.equal(mediumCautious.usableDownstream, true);

  const mediumCross = svc.validate(claim({
    supportiveEvidence: ['right upper lobe opacity', 'air bronchogram'],
    refutingEvidence: ['clear lung fields'],
  }));
  assert.equal(mediumCross.confidence, 'Medium');
  assert.equal(mediumCross.action, 'cross-check');

  const lowOnlyRefuting = svc.validate(claim({
    conclusion: 'Right upper lobe hyperinflation',
    supportiveEvidence: [],
    refutingEvidence: ['no increased lucency', 'no diaphragmatic flattening'],
  }));
  assert.equal(lowOnlyRefuting.confidence, 'Low');
  assert.equal(lowOnlyRefuting.action, 're-invoke');
  assert.equal(lowOnlyRefuting.usableDownstream, false);

  // Each criterion is checked independently: a failed one forces Low/re-invoke.
  for (const failed of ['visible', 'unambiguous', 'noContradiction', 'sufficient']) {
    const r = svc.validate(claim({
      supportiveEvidence: ['opacity', 'air bronchogram'],
      criteria: { ...ALL_OK, [failed]: false },
    }));
    assert.equal(r.confidence, 'Low', 'failing ' + failed + ' must force Low');
    assert.equal(r.action, 're-invoke', 'failing ' + failed + ' must request re-invocation');
    assert.deepEqual(r.criteriaFailed, [failed], 'criteriaFailed must name only ' + failed);
  }

  // Counterexamples: malformed claims are rejected, not silently accepted.
  assert.throws(() => svc.validate({ tool: 'x' }), TypeError, 'missing conclusion must throw');
  assert.throws(() => svc.validate(claim({ supportiveEvidence: 'opacity' })), TypeError, 'non-array evidence must throw');
  assert.throws(() => svc.validate(claim({ supportiveEvidence: ['   '] })), TypeError, 'blank evidence must throw');

  // --- 2. Batch confidence counts, low-confidence rate, conflict accounting ---
  const batch = svc.validateBatch([
    claim({ tool: 'MedGemma', conclusion: 'Pneumonia', supportiveEvidence: ['opacity', 'air bronchogram'] }),
    claim({ tool: 'LLaVA-Rad', conclusion: 'Pneumonia', supportiveEvidence: [], refutingEvidence: ['clear lung fields'] }),
    claim({ tool: 'CheXagent', conclusion: 'Cardiomegaly', supportiveEvidence: ['enlarged cardiac silhouette'] }),
  ]);
  assert.equal(batch.total, 3);
  assert.deepEqual(batch.counts, { High: 1, Medium: 1, Low: 1 }, 'counts must be derived from the three claims');
  assert.ok(Math.abs(batch.lowConfidenceRate - 1 / 3) < 1e-12, 'lowConfidenceRate must be Low/total = 1/3');
  const kinds = batch.conflicts.map((c) => c.kind).sort();
  assert.deepEqual(kinds, ['accept-vs-reject', 'divergent-accepted'], 'same-conclusion accept/reject plus divergent accepted conclusions');
  assert.equal(batch.needsCrossCheck, true, 'a re-invoke or cross-check action must require cross-check');

  const consistent = svc.validateBatch([
    claim({ tool: 'A', conclusion: 'Pneumonia', supportiveEvidence: ['a', 'b'] }),
    claim({ tool: 'B', conclusion: 'Pneumonia', supportiveEvidence: ['a'] }),
  ]);
  assert.equal(consistent.lowConfidenceRate, 0);
  assert.deepEqual(consistent.conflicts, [], 'agreeing accepted conclusions must not be a conflict');
  assert.equal(consistent.needsCrossCheck, false);

  // --- 3. Aggregate statistics and retention ---
  const stats = svc.stats();
  // 8 single validate() calls (4 decision-table + 4 criterion checks)
  // + 1 batch of 3 + 1 batch of 2 = 13 claims recorded in 10 batches.
  assert.equal(stats.claims, 13, 'stats must count every validated claim');
  assert.equal(stats.batches, 10, 'stats must count every recorded validation batch');
  assert.equal(stats.High, 3, 'High count must match the High verdicts');
  assert.equal(stats.Medium, 4, 'Medium count must match the Medium verdicts');
  assert.equal(stats.Low, 6, 'Low count must match the Low verdicts');
  assert.equal(stats.accept, 3, 'accept count must match High/accept verdicts');
  assert.equal(stats.crossCheck, 1, 'cross-check count must match the contradicted verdict');
  assert.equal(stats.cautious, 3, 'cautious count must match single-support verdicts');
  assert.equal(stats.reInvoke, 6, 're-invoke count must match all Low verdicts');
  assert.equal(stats.conflicts, 2, 'stats must accumulate the batch conflicts');
  assert.equal(stats.reInvoke + stats.crossCheck + stats.cautious + stats.accept, stats.claims, 'every verdict must map to exactly one action bucket');
  assert.equal(stats.High + stats.Medium + stats.Low, stats.claims, 'every verdict must land in exactly one confidence bucket');

  assert.equal(observed.length, 10, 'onValidation must fire once per recorded batch');
  assert.ok(observed.every((b) => Array.isArray(b.results) && b.results.length > 0));
  off();
  svc.validate(claim({ supportiveEvidence: ['a', 'b'] }));
  assert.equal(observed.length, 10, 'unsubscribed listener must not fire again');

  const recent = svc.recent(2);
  assert.equal(recent.length, 2, 'recent(n) must return the last n records');
  assert.equal(recent[recent.length - 1].results[0].confidence, 'High', 'recent must expose the latest verdict');

  // --- 4. Real Session event intake: a tool/result event carrying a claim ---
  const beforeEvent = svc.stats();
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'real Session must be usable');
  const callId = 'edv-runtime-check-call';
  session.append('tool/call', {
    turn: 0,
    step: 0,
    callId,
    name: 'bash',
    arguments: JSON.stringify({ command: 'true', description: 'edv runtime check' }),
  });
  session.append('tool/result', {
    turn: 0,
    step: 0,
    message: {
      id: 'edv-runtime-check-result',
      role: 'tool',
      content: [{ type: 'text', text: 'no focal opacity; sharp costophrenic angles' }],
      source: { kind: 'tool', callId },
      toolCallId: callId,
    },
    edvClaim: {
      tool: 'MedGemma',
      conclusion: 'Pleural effusion',
      supportiveEvidence: [],
      refutingEvidence: ['sharp costophrenic angles', 'no meniscus sign'],
      criteria: { ...ALL_OK },
    },
  }, { surfaceOp: 'append' });
  await new Promise((resolve) => setTimeout(resolve, 0));

  const afterEvent = svc.stats();
  assert.equal(afterEvent.claims, beforeEvent.claims + 1, 'a real tool/result event with an EDV claim must be validated');
  assert.equal(afterEvent.Low, beforeEvent.Low + 1, 'the event claim has only refuting evidence and must be Low');
  assert.equal(afterEvent.reInvoke, beforeEvent.reInvoke + 1, 'the event claim must trigger re-invocation');
  const eventRecord = svc.recent(1)[0];
  assert.equal(eventRecord.sessionId, session.id, 'the record must be attributed to the real Session');
  assert.equal(eventRecord.results[0].conclusion, 'Pleural effusion');
  assert.equal(eventRecord.results[0].action, 're-invoke');
}

/**
 * A real Agent turn must (a) reach EDV through a model-visible deterministic
 * entry point and (b) carry the verdict back into the following request, so the
 * evaluation actually feeds the director loop instead of sitting in an
 * unreferenced service. The tool name is not hardcoded: it is discovered by
 * the claim-shaped input schema, so a renamed tool still passes.
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(typeof entryId, 'string', 'integrationCheck needs the real entry id');
  assert.equal(role, 'evaluationFeedback', 'this Entry declares the evaluationFeedback role');
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper');
  assert.ok(ctx && typeof ctx.reflect?.get === 'function', 'real host reflection must be available');

  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc, 'the installed plugin must register ' + SERVICE + ' in the integration Profile');
  assert.equal(typeof svc.validate, 'function');
  assert.equal(typeof svc.stats, 'function');

  const schemas = ctx.tools.schemas();
  assert.ok(Array.isArray(schemas), 'the host must expose model-visible tool schemas');
  const candidate = schemas.find((schema) => {
    const props = toolSchemaProperties(schema);
    return Object.prototype.hasOwnProperty.call(props, 'conclusion')
      && Object.prototype.hasOwnProperty.call(props, 'supportiveEvidence');
  });
  assert.ok(
    candidate,
    'the EDV must be reachable from the executing loop as a model-visible deterministic tool whose input schema contains "conclusion" and "supportiveEvidence" (service-only exposure is not an executed feedback mechanism)',
  );

  const beforeTurn = svc.stats();
  const claimInput = {
    tool: 'MedGemma',
    conclusion: 'Right upper lobe hyperinflation',
    supportiveEvidence: [],
    refutingEvidence: ['no increased lucency', 'no flattening of the diaphragm'],
    criteria: { ...ALL_OK },
  };
  const finalText = 'EDV 判定：Low，re-invoke，改用 LLaVA-Rad 交叉核对。';
  const { requests, events } = await runTask({
    prompt: '用 EDV 校验 MedGemma 对 "Right upper lobe hyperinflation" 的诊断陈述，并按校验结论决定下一步。',
    responses: [{ tool: candidate.name, arguments: claimInput }, finalText],
  });

  assert.equal(requests.length, 2, 'the turn must make the declared tool call and then the final model request');
  const first = requests[0];
  assert.ok(Array.isArray(first.tools) && first.tools.some((tool) => tool.name === candidate.name), candidate.name + ' must be model-visible in the first request');
  assert.match(messageTexts(first.messages), /Right upper lobe hyperinflation/, 'the submitted diagnostic statement must reach the model');

  const calls = events.filter((event) => event.type === 'tool/call');
  assert.equal(calls.length, 1, 'the Agent turn must dispatch exactly one EDV call');
  assert.equal(calls[0].data.name, candidate.name);
  assert.deepEqual(JSON.parse(calls[0].data.arguments), claimInput, 'the EDV tool must receive the structured claim');

  const settled = events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === calls[0].data.callId);
  assert.ok(settled, 'the EDV call must produce a real tool/result event');
  assert.notEqual(settled.data.message.isError, true, 'the deterministic EDV tool must not fail on a valid claim');
  const verdictText = resultText(settled.data.message.content);
  assert.match(verdictText, /Low/, 'the tool result must carry the Low confidence level');
  assert.match(verdictText, /re-invoke/, 'the tool result must carry the re-invoke action');

  const second = requests[1];
  assert.equal(second.messages.filter((message) => message.role === 'tool').length, 1, 'the verdict must travel back to the model');
  const modelVisible = messageTexts(second.messages);
  assert.match(modelVisible, /Low/, 'the second request must contain the Low verdict');
  assert.match(modelVisible, /re-invoke/, 'the second request must contain the re-invoke action');

  const afterTurn = svc.stats();
  assert.equal(afterTurn.claims, beforeTurn.claims + 1, 'the real turn must record exactly one EDV validation');
  assert.equal(afterTurn.Low, beforeTurn.Low + 1, 'the recorded verdict must be Low');
  assert.equal(afterTurn.reInvoke, beforeTurn.reInvoke + 1, 'the recorded verdict must count one re-invocation trigger');
  assert.ok(afterTurn.Low / afterTurn.claims >= 0 && afterTurn.Low / afterTurn.claims <= 1, 'low-confidence share must stay normalized');

  const assistant = events.filter((event) => event.type === 'assistant/message').pop();
  assert.ok(assistant, 'the turn must record a final assistant message');
  assert.equal(resultText(assistant.data.message.content), finalText, 'the final answer must be the deterministic model response');
}