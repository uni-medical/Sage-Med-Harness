const TOOL_NAME = 'medctx-submit-evidence';
const SECTION_NAME = 'medctx-evidence-ri';

function isNonEmptyText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function collectText(value, seen = new Set()) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value + '\n';
  if (typeof value !== 'object') return '';
  if (seen.has(value)) return '';
  seen.add(value);
  let output = '';
  for (const key of Object.keys(value)) output += collectText(value[key], seen);
  return output;
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.text === 'string') {
    try { return JSON.parse(raw.text); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

async function executeTool(ctx, assert, toolName, callId, args) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tools.execute must return results');
  const hit = batch.results.find((entry) => entry && entry.callId === callId);
  assert.ok(hit, 'missing tool result for ' + callId);
  const item = hit && hit.result;
  assert.ok(item && typeof item === 'object', 'missing tool result item for ' + callId);
  return item;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const uid = globalThis.crypto.randomUUID();
  const toolName = TOOL_NAME;
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  let registered = false;
  for (const definition of definitions) {
    if (definition && definition.name === toolName) {
      registered = true;
      break;
    }
  }
  assert.ok(registered, 'registered tool missing: ' + toolName);

  const query = 'runtime-query-' + uid;
  const hypothesis = 'runtime-hypothesis-' + uid;
  const qA = 'runtime-q-alpha-' + uid;
  const qB = 'runtime-q-beta-' + uid;
  const excerpt = 'runtime-excerpt-' + uid;
  const ignoredText = 'runtime-ignored-text-' + uid;
  const ignoredContent = 'runtime-ignored-content-' + uid;
  const fallbackText = 'runtime-text-' + uid;
  const ignoredContentB = 'runtime-ignored-content-b-' + uid;
  const emptySource = 'runtime-empty-source-' + uid;
  const sourceA = 'runtime-source-a-' + uid;
  const titleA = 'runtime-title-a-' + uid;
  const sourceB = 'runtime-source-b-' + uid;

  const firstArgs = {
    query,
    hypothesis,
    subQuestions: [qA, qB],
    retrieved: [
      {
        subQuestion: qA,
        documents: [
          { excerpt, text: ignoredText, content: ignoredContent, source: sourceA, title: titleA }
        ]
      },
      {
        subQuestion: qB,
        documents: [
          { excerpt: '   ', text: fallbackText, content: ignoredContentB, source: sourceB },
          { excerpt: '   ', content: '   ', source: emptySource }
        ]
      }
    ]
  };

  const baselineAssembled = await ctx.systemPrompt.assemble({});
  assert.ok(baselineAssembled && typeof baselineAssembled === 'object', 'assemble must return an object');
  const baselineText = collectText(baselineAssembled);
  assert.equal(baselineText.includes(excerpt), false, 'baseline must not contain new evidence');
  assert.equal(baselineText.includes(qA), false, 'baseline must not contain new subquestion');

  const firstItem = await executeTool(
    ctx,
    assert,
    toolName,
    'runtime-call-first-' + uid,
    firstArgs
  );
  assert.equal(firstItem.isError, false, firstItem.error && firstItem.error.message ? firstItem.error.message : 'unexpected tool error');
  const firstValue = firstItem.value;
  assert.ok(firstValue && typeof firstValue === 'object', 'first tool value must be an object');
  assert.equal(firstValue.updated, true, firstValue.reason);
  assert.ok(typeof firstValue.report === 'string', 'report must be a string');
  assert.ok(firstValue.report.includes(query), 'report must include query');
  assert.ok(firstValue.report.includes(hypothesis), 'report must include hypothesis');
  assert.ok(firstValue.report.includes(qA), 'report must include qA');
  assert.ok(firstValue.report.includes(qB), 'report must include qB');
  assert.ok(firstValue.report.includes(excerpt), 'excerpt must take priority when extracting text');
  assert.ok(firstValue.report.includes(fallbackText), 'text must be used when excerpt is blank');
  assert.ok(firstValue.report.includes(sourceA), 'report must include source metadata');
  assert.ok(firstValue.report.includes(titleA), 'report must include title metadata');
  assert.ok(firstValue.report.includes(sourceB), 'report must include sourceB metadata');
  assert.equal(firstValue.report.includes(ignoredText), false, 'text must not override non-empty excerpt');
  assert.equal(firstValue.report.includes(ignoredContent), false, 'content must not override non-empty excerpt');
  assert.equal(firstValue.report.includes(ignoredContentB), false, 'content must not override non-empty text');
  assert.equal(firstValue.report.includes(emptySource), false, 'documents with no usable text must be filtered out');

  const afterFirst = collectText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterFirst.includes(SECTION_NAME), 'Ri section must be injected into assembled prompt');
  assert.ok(afterFirst.includes(excerpt), 'extracted evidence must be injected into assembled prompt');
  assert.ok(afterFirst.includes(fallbackText), 'fallback extracted evidence must be injected');
  assert.ok(afterFirst.includes(qA), 'qA must be injected');
  assert.ok(afterFirst.includes(qB), 'qB must be injected');
  assert.ok(afterFirst.includes(query), 'query must be injected');
  assert.ok(afterFirst.includes(hypothesis), 'hypothesis must be injected');
  assert.ok(afterFirst.includes(sourceA), 'sourceA must be injected');
  assert.ok(afterFirst.includes(titleA), 'titleA must be injected');
  assert.equal(afterFirst.includes(ignoredText), false, 'ignored text must not leak into prompt');
  assert.equal(afterFirst.includes(ignoredContent), false, 'ignored content must not leak into prompt');
  assert.equal(afterFirst.includes(emptySource), false, 'filtered document must not leak into prompt');

  const qC = 'runtime-q-gamma-' + uid;
  const newEvidence = 'runtime-new-evidence-' + uid;
  const newSource = 'runtime-new-source-' + uid;
  const secondArgs = {
    query,
    hypothesis,
    subQuestions: [qC],
    retrieved: [
      { subQuestion: qC, documents: [{ content: newEvidence, source: newSource }] }
    ]
  };

  const secondItem = await executeTool(
    ctx,
    assert,
    toolName,
    'runtime-call-second-' + uid,
    secondArgs
  );
  assert.equal(secondItem.isError, false, secondItem.error && secondItem.error.message ? secondItem.error.message : 'unexpected tool error');
  const secondValue = secondItem.value;
  assert.equal(secondValue.updated, true, secondValue.reason);
  assert.ok(typeof secondValue.report === 'string', 'updated report must be a string');
  assert.ok(secondValue.report.includes(newEvidence), 'updated report must include new evidence');
  assert.equal(secondValue.report.includes(excerpt), false, 'updated report must replace old Ri');

  const afterSecond = collectText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterSecond.includes(qC), 'updated Qi must be injected');
  assert.ok(afterSecond.includes(newEvidence), 'updated evidence must be injected');
  assert.ok(afterSecond.includes(newSource), 'updated source must be injected');
  assert.equal(afterSecond.includes(qA), false, 'old qA must be replaced in context');
  assert.equal(afterSecond.includes(qB), false, 'old qB must be replaced in context');
  assert.equal(afterSecond.includes(excerpt), false, 'old excerpt must be replaced in context');
  assert.equal(afterSecond.includes(fallbackText), false, 'old fallback text must be replaced in context');

  const qDup = 'runtime-q-dup-' + uid;
  const dupEvidence = 'runtime-dup-evidence-' + uid;
  const duplicateArgs = {
    query,
    hypothesis,
    subQuestions: [qDup, qDup],
    retrieved: [
      { subQuestion: qDup, documents: [{ excerpt: dupEvidence }] }
    ]
  };
  const duplicateItem = await executeTool(
    ctx,
    assert,
    toolName,
    'runtime-call-duplicate-' + uid,
    duplicateArgs
  );
  assert.equal(duplicateItem.isError, false, duplicateItem.error && duplicateItem.error.message ? duplicateItem.error.message : 'unexpected tool error');
  const duplicateValue = duplicateItem.value;
  assert.equal(duplicateValue.updated, false, 'duplicate Qi must be rejected');
  assert.ok(isNonEmptyText(duplicateValue.reason), 'duplicate rejection must include a reason');
  const afterDuplicate = collectText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterDuplicate.includes(newEvidence), 'rejected duplicate update must preserve current Ri');
  assert.equal(afterDuplicate.includes(dupEvidence), false, 'rejected duplicate evidence must not be injected');
  assert.equal(afterDuplicate.includes(qDup), false, 'rejected duplicate subquestion must not be injected');

  const qMissing = 'runtime-q-missing-' + uid;
  const missingArgs = {
    query,
    hypothesis,
    subQuestions: [qMissing],
    retrieved: []
  };
  const missingItem = await executeTool(
    ctx,
    assert,
    toolName,
    'runtime-call-missing-' + uid,
    missingArgs
  );
  assert.equal(missingItem.isError, false, missingItem.error && missingItem.error.message ? missingItem.error.message : 'unexpected tool error');
  const missingValue = missingItem.value;
  assert.equal(missingValue.updated, false, 'missing retrieval entry must be rejected');
  assert.ok(isNonEmptyText(missingValue.reason), 'missing rejection must include a reason');
  const afterMissing = collectText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterMissing.includes(newEvidence), 'rejected missing update must preserve current Ri');
  assert.equal(afterMissing.includes(qMissing), false, 'rejected missing subquestion must not be injected');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  assert.equal(typeof runTask, 'function', 'runTask must be provided');

  const uid = globalThis.crypto.randomUUID();
  const toolName = TOOL_NAME;
  const query = 'integration-query-' + uid;
  const hypothesis = 'integration-hypothesis-' + uid;
  const q1 = 'integration-q-' + uid;
  const evidence = 'integration-evidence-' + uid;
  const source = 'integration-source-' + uid;
  const args = {
    query,
    hypothesis,
    subQuestions: [q1],
    retrieved: [
      { subQuestion: q1, documents: [{ excerpt: evidence, source }] }
    ]
  };

  const result = await runTask({
    prompt: 'Run one evidence-memory submission for task ' + uid,
    responses: [
      { tool: toolName, arguments: args },
      'Evidence submission completed.'
    ]
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(Array.isArray(result.events), 'runTask must return events');
  assert.ok(result.requests.length >= 2, 'expected at least two model requests');

  const firstRequestText = collectText(result.requests[0]);
  assert.equal(firstRequestText.includes(evidence), false, 'evidence must not appear before tool execution');

  const call = result.events.find((event) =>
    event && event.type === 'tool/call' && event.data && event.data.name === toolName
  );
  assert.ok(call, 'missing tool/call event for ' + toolName);
  assert.ok(call.data && isNonEmptyText(call.data.callId), 'tool/call event must include callId');

  const matched = result.events.find((event) =>
    event && event.type === 'tool/result' &&
    event.data && event.data.message &&
    event.data.message.toolCallId === call.data.callId
  );
  assert.ok(matched, 'missing tool/result event for callId ' + call.data.callId);
  const message = matched.data.message;
  assert.notEqual(message.isError, true, message.error && message.error.message ? message.error.message : 'tool result must not be an error');
  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object' && !Array.isArray(payload), 'decoded tool payload must be an object');
  assert.equal(payload.updated, true, payload.reason);
  assert.ok(typeof payload.report === 'string', 'tool report must be a string');
  assert.ok(payload.report.includes(evidence), 'tool report must include submitted evidence');
  assert.ok(payload.report.includes(q1), 'tool report must include submitted subquestion');
  assert.ok(payload.report.includes(query), 'tool report must include query');
  assert.ok(payload.report.includes(hypothesis), 'tool report must include hypothesis');
  assert.ok(payload.report.includes(source), 'tool report must include source');

  const secondRequestText = collectText(result.requests[1]);
  assert.ok(secondRequestText.includes(SECTION_NAME), 'Ri section must be injected into the next model request');
  assert.ok(secondRequestText.includes(evidence), 'evidence report must be injected into the next model request');
  assert.ok(secondRequestText.includes(q1), 'subquestion must be injected into the next model request');
  assert.ok(secondRequestText.includes(query), 'query must be injected into the next model request');
  assert.ok(secondRequestText.includes(hypothesis), 'hypothesis must be injected into the next model request');
  assert.ok(secondRequestText.includes(source), 'source must be injected into the next model request');
}
