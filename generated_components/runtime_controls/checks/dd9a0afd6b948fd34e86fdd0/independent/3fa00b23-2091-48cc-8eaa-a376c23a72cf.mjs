const GENERATOR_ROLE = 'rubric-generator';
const EVALUATED_ROLE = 'evaluated-model';
const CONTROL_TOOL = 'airg-access-split-control';
const MARKER_PREFIX = '[airg-access-split:';
const GENERATOR_MARKER = MARKER_PREFIX + 'rubric-generator]';
const EVALUATED_MARKER = MARKER_PREFIX + 'evaluated-model]';

function appendText(value, out, seen, depth) {
  if (depth > 10) return;
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (value === undefined || value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) appendText(item, out, seen, depth + 1);
    return;
  }
  for (const key of Object.keys(value)) {
    appendText(value[key], out, seen, depth + 1);
  }
}

function promptTextOf(assembled) {
  const out = [];
  const seen = new Set();
  if (assembled && typeof assembled === 'object') {
    appendText(assembled.sections, out, seen, 0);
    appendText(assembled.contexts, out, seen, 0);
  }
  return out.join('\n');
}

function requestSystemText(request) {
  const out = [];
  const seen = new Set();
  if (!request || typeof request !== 'object') return '';
  appendText(request.systemPrompt, out, seen, 0);
  appendText(request.system, out, seen, 0);
  appendText(request.systemMessage, out, seen, 0);
  const messages = request.messages;
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (!message || typeof message !== 'object') continue;
      const roleName = typeof message.role === 'string' ? message.role : '';
      const isSystem = roleName === 'system' || roleName === 'developer' || message.type === 'system';
      if (!isSystem) continue;
      appendText(message.content, out, seen, 0);
      appendText(message.text, out, seen, 0);
    }
  }
  return out.join('\n');
}

function laterSystemText(requests, startIndex) {
  let text = '';
  for (let index = startIndex; index < requests.length; index++) {
    text += '\n' + requestSystemText(requests[index]);
  }
  return text;
}

function assembleOptionsForShape(shape, sessionId) {
  if (shape === 'sessionId') return { sessionId };
  if (shape === 'session') return { session: { id: sessionId } };
  if (shape === 'agent') return { agent: { session: { id: sessionId } } };
  return { sessionId, session: { id: sessionId } };
}

async function assembleTextByShape(ctx, sessionId, shape) {
  const assembled = await ctx.systemPrompt.assemble(assembleOptionsForShape(shape, sessionId));
  return promptTextOf(assembled);
}

async function assembleDiscover(ctx, sessionId) {
  const shapes = ['sessionId', 'session', 'agent', 'both'];
  let firstResult = null;
  let lastError = null;
  for (const shape of shapes) {
    try {
      const text = await assembleTextByShape(ctx, sessionId, shape);
      if (!firstResult) firstResult = { text, shape };
      if (text.includes(MARKER_PREFIX)) return { text, shape };
    } catch (error) {
      lastError = error;
    }
  }
  if (firstResult) return firstResult;
  if (lastError) throw lastError;
  return { text: '', shape: 'sessionId' };
}

async function executeControl(ctx, assert, callId, args) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: CONTROL_TOOL,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'control tool batch must return a results array');
  const hit = batch.results.find((item) => item && item.callId === callId);
  assert.ok(hit && hit.result, 'control tool did not return result for callId ' + callId);
  return hit.result;
}

async function controlValue(ctx, assert, callId, args) {
  const item = await executeControl(ctx, assert, callId, args);
  assert.equal(item.isError, false, item.error?.message || ('control tool returned protocol error for ' + callId));
  return item.value;
}

async function safeControl(ctx, callId, args) {
  try {
    await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: CONTROL_TOOL,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
  } catch {
  }
}

function decodeToolPayload(raw) {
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

function findToolPayload(result, assert, expectedTool) {
  assert.ok(Array.isArray(result.events), 'runTask must return an events array');
  const call = result.events.find((event) => event?.type === 'tool/call' && event?.data?.name === expectedTool);
  assert.ok(call && call.data && call.data.callId, 'tool/call event missing for ' + expectedTool);
  const toolCallId = call.data.callId;
  const resultEvent = result.events.find((event) => event?.type === 'tool/result' && event?.data?.message?.toolCallId === toolCallId);
  assert.ok(resultEvent && resultEvent.data && resultEvent.data.message, 'tool/result event missing for callId ' + toolCallId);
  const message = resultEvent.data.message;
  assert.notEqual(message.isError, true, 'tool returned protocol error: ' + (message.error?.message || ''));
  return decodeToolPayload(message.content);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  assert.equal(typeof ctx?.tools?.definitions, 'function', 'ctx.tools.definitions must be a function');
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions must return an array');
  const definitionFound = definitions.some((item) => {
    if (!item || typeof item !== 'object') return false;
    return item.name === CONTROL_TOOL || item.tool?.name === CONTROL_TOOL || item.definition?.name === CONTROL_TOOL;
  });
  assert.equal(definitionFound, true, 'control tool must be registered: ' + CONTROL_TOOL);
  assert.equal(typeof ctx?.systemPrompt?.assemble, 'function', 'ctx.systemPrompt.assemble must be a function');

  const runId = globalThis.crypto.randomUUID();
  const generatorSession = 'airg-checks-gen-' + runId;
  const evaluatedSession = 'airg-checks-eval-' + runId;
  const missingSession = 'airg-checks-missing-' + runId;
  const unknownSession = 'airg-checks-unknown-' + runId;
  const summary = 'SYN-SUMMARY-' + runId;
  const reference = 'SYN-REFERENCE-' + runId;
  const pipelineResource = 'SYN-PIPELINE-' + runId;
  const webTool = 'SYN-WEB-SEARCH-' + runId;
  const pubmedTool = 'SYN-PUBMED-SEARCH-' + runId;
  const evalLeakRef = 'SYN-EVAL-LEAK-REF-' + runId;
  const evalLeakTool = 'SYN-EVAL-LEAK-TOOL-' + runId;
  const conflictResource = 'SYN-CONFLICT-RESOURCE-' + runId;
  let originalSwitch = null;

  try {
    const generatorBound = await controlValue(ctx, assert, 'bind-gen-' + runId, {
      action: 'bind',
      sessionId: generatorSession,
      role: GENERATOR_ROLE,
      caseSummary: summary,
      referenceDecision: reference,
      searchTools: [webTool, pubmedTool]
    });
    assert.equal(generatorBound.ok, true, 'generator bind must succeed');
    assert.equal(generatorBound.role, GENERATOR_ROLE);

    const evaluatedBound = await controlValue(ctx, assert, 'bind-eval-' + runId, {
      action: 'bind',
      sessionId: evaluatedSession,
      role: EVALUATED_ROLE,
      caseSummary: summary,
      pipelineResources: [pipelineResource],
      referenceDecision: evalLeakRef,
      searchTools: [evalLeakTool]
    });
    assert.equal(evaluatedBound.ok, true, 'evaluated bind must succeed');
    assert.equal(evaluatedBound.role, EVALUATED_ROLE);

    const discovered = await assembleDiscover(ctx, generatorSession);
    const shape = discovered.shape;
    const genOnInitial = discovered.text;
    assert.ok(genOnInitial.includes(GENERATOR_MARKER), 'generator view marker must render');
    assert.ok(genOnInitial.includes(summary), 'generator must see case summary');
    assert.ok(genOnInitial.includes(reference), 'default reference access must expose synthetic reference decision to generator');
    assert.ok(genOnInitial.includes(webTool), 'generator must see declared web search tool');
    assert.ok(genOnInitial.includes(pubmedTool), 'generator must see declared PubMed search tool');
    assert.ok(genOnInitial.includes('[合成参考决策'), 'generator must see reference section header');
    assert.ok(genOnInitial.includes('[检索依据要求]'), 'generator must see search grounding requirement');
    assert.ok(genOnInitial.includes('[rubric 生成要求]'), 'generator must see rubrics generation instruction');
    assert.equal(genOnInitial.includes(pipelineResource), false, 'generator must not see evaluated pipeline resources');
    assert.equal(genOnInitial.includes(evalLeakRef), false, 'generator must not see evaluated-side supplied reference');

    const evalBefore = await assembleTextByShape(ctx, evaluatedSession, shape);
    assert.ok(evalBefore.includes(EVALUATED_MARKER), 'evaluated view marker must render');
    assert.ok(evalBefore.includes(summary), 'evaluated model must see case summary');
    assert.ok(evalBefore.includes(pipelineResource), 'evaluated model must see pipeline resources');
    assert.ok(evalBefore.includes('流水线资源:'), 'evaluated model must see pipeline resource section');
    assert.equal(evalBefore.includes(reference), false, 'evaluated model must not see generator reference decision');
    assert.equal(evalBefore.includes(webTool), false, 'evaluated model must not see generator web search tool');
    assert.equal(evalBefore.includes(pubmedTool), false, 'evaluated model must not see generator PubMed search tool');
    assert.equal(evalBefore.includes(evalLeakRef), false, 'evaluated bind must strip supplied referenceDecision');
    assert.equal(evalBefore.includes(evalLeakTool), false, 'evaluated bind must strip supplied searchTools');
    assert.equal(evalBefore.includes(GENERATOR_MARKER), false, 'evaluated model must not see generator role view');
    assert.equal(evalBefore.includes('[合成参考决策'), false, 'evaluated model must not see reference section');
    assert.equal(evalBefore.includes('[检索依据要求]'), false, 'evaluated model must not see search requirement');
    assert.equal(evalBefore.includes('[rubric 生成要求]'), false, 'evaluated model must not see generator instructions');

    const enabled = await controlValue(ctx, assert, 'switch-true-' + runId, {
      action: 'set-reference-access',
      active: true
    });
    assert.equal(enabled.ok, true, 'set-reference-access true must succeed');
    assert.equal(enabled.referenceAccessEnabled, true);
    assert.equal(enabled.previousReferenceAccessEnabled, true, 'default reference access must be enabled before explicit toggle');
    originalSwitch = enabled.previousReferenceAccessEnabled;

    const genOn = await assembleTextByShape(ctx, generatorSession, shape);
    assert.equal(genOn, genOnInitial, 'explicit true must preserve default-enabled generator view');

    const invalidSwitch = await controlValue(ctx, assert, 'switch-invalid-' + runId, {
      action: 'set-reference-access'
    });
    assert.equal(invalidSwitch.ok, false, 'missing active value must be rejected');
    assert.equal(invalidSwitch.code, 'invalid-reference-switch');
    assert.equal(await assembleTextByShape(ctx, generatorSession, shape), genOn, 'invalid switch must not alter state');

    const conflict = await controlValue(ctx, assert, 'bind-conflict-' + runId, {
      action: 'bind',
      sessionId: generatorSession,
      role: EVALUATED_ROLE,
      caseSummary: summary,
      pipelineResources: [conflictResource]
    });
    assert.equal(conflict.ok, false, 'role conflict must be rejected');
    assert.equal(conflict.code, 'role-conflict');
    const afterConflict = await assembleTextByShape(ctx, generatorSession, shape);
    assert.ok(afterConflict.includes(reference), 'rejected role conflict must keep original generator binding');
    assert.equal(afterConflict.includes(conflictResource), false, 'rejected role conflict must not add evaluated resources');

    const missing = await controlValue(ctx, assert, 'bind-missing-' + runId, {
      action: 'bind',
      sessionId: missingSession,
      role: GENERATOR_ROLE,
      referenceDecision: reference
    });
    assert.equal(missing.ok, false, 'missing caseSummary must be rejected');
    assert.equal(missing.code, 'missing-case-summary');
    const missingView = await assembleTextByShape(ctx, missingSession, shape);
    assert.equal(missingView.includes(MARKER_PREFIX), false, 'rejected binding must not register a session view');
    assert.equal(missingView.includes(reference), false, 'rejected binding must not expose reference');

    const noSession = await controlValue(ctx, assert, 'bind-nosession-' + runId, {
      action: 'bind',
      role: GENERATOR_ROLE,
      caseSummary: summary,
      referenceDecision: reference,
      searchTools: [webTool]
    });
    assert.equal(noSession.ok, false, 'missing sessionId must be rejected without agent context');
    assert.equal(noSession.code, 'missing-session-id');

    const disabled = await controlValue(ctx, assert, 'switch-false-' + runId, {
      action: 'set-reference-access',
      active: false
    });
    assert.equal(disabled.ok, true, 'set-reference-access false must succeed');
    assert.equal(disabled.referenceAccessEnabled, false);
    assert.equal(disabled.previousReferenceAccessEnabled, true);

    const genOff = await assembleTextByShape(ctx, generatorSession, shape);
    assert.ok(genOff.includes(GENERATOR_MARKER), 'generator marker must still render with reference disabled');
    assert.ok(genOff.includes(summary), 'generator must still see summary with reference disabled');
    assert.ok(genOff.includes('参考信息授予: 关闭'), 'generator must see disabled reference notice');
    assert.ok(genOff.includes('仅依据以上合成病例摘要生成 rubrics'), 'generator must be instructed to use summary only');
    assert.equal(genOff.includes(reference), false, 'generator must not see reference decision when disabled');
    assert.equal(genOff.includes(webTool), false, 'generator must not see web search tool when disabled');
    assert.equal(genOff.includes(pubmedTool), false, 'generator must not see PubMed search tool when disabled');
    assert.equal(genOff.includes('[合成参考决策'), false, 'generator must not see reference section header when disabled');
    assert.equal(genOff.includes('[检索依据要求]'), false, 'generator must not see search requirement when disabled');
    assert.equal(genOff.includes('[rubric 生成要求]'), false, 'generator must not see reference-grounded generation instruction when disabled');
    assert.equal(genOff === genOn, false, 'reference switch must change generator view');

    const evalOff = await assembleTextByShape(ctx, evaluatedSession, shape);
    assert.equal(evalOff, evalBefore, 'reference switch must not change evaluated model view');

    const reenabled = await controlValue(ctx, assert, 'switch-retrue-' + runId, {
      action: 'set-reference-access',
      active: true
    });
    assert.equal(reenabled.ok, true, 'set-reference-access back to true must succeed');
    assert.equal(reenabled.referenceAccessEnabled, true);
    assert.equal(reenabled.previousReferenceAccessEnabled, false);
    assert.equal(await assembleTextByShape(ctx, generatorSession, shape), genOn, 're-enabled generator view must restore reference view');
    assert.equal(await assembleTextByShape(ctx, evaluatedSession, shape), evalBefore, 'evaluated view must stay invariant across all switches');

    const releasedGen = await controlValue(ctx, assert, 'release-gen-' + runId, {
      action: 'release-session',
      sessionId: generatorSession
    });
    assert.equal(releasedGen.ok, true, 'release-session must succeed');
    assert.equal(releasedGen.released, true, 'bound generator session must be released');
    const releasedGenView = await assembleTextByShape(ctx, generatorSession, shape);
    assert.equal(releasedGenView.includes(MARKER_PREFIX), false, 'released generator session must render no role section');
    assert.equal(releasedGenView.includes(summary), false, 'released generator session must render no summary');
    const releasedAgain = await controlValue(ctx, assert, 'release-gen-again-' + runId, {
      action: 'release-session',
      sessionId: generatorSession
    });
    assert.equal(releasedAgain.ok, true, 'second release-session must succeed');
    assert.equal(releasedAgain.released, false, 'second release-session must report no session removed');
    assert.equal(await assembleTextByShape(ctx, evaluatedSession, shape), evalBefore, 'releasing generator must not affect evaluated session');
    const unknownView = await assembleTextByShape(ctx, unknownSession, shape);
    assert.equal(unknownView.includes(MARKER_PREFIX), false, 'unknown session must render no role section');
  } finally {
    await safeControl(ctx, 'release-gen-final-' + runId, { action: 'release-session', sessionId: generatorSession });
    await safeControl(ctx, 'release-eval-final-' + runId, { action: 'release-session', sessionId: evaluatedSession });
    if (originalSwitch !== null) {
      await safeControl(ctx, 'restore-final-' + runId, { action: 'set-reference-access', active: originalSwitch });
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  assert.equal(typeof runTask, 'function', 'runTask must be provided');

  const runId = globalThis.crypto.randomUUID();
  const summary = 'SYN-INT-SUMMARY-' + runId;
  const reference = 'SYN-INT-REFERENCE-' + runId;
  const pipelineResource = 'SYN-INT-PIPELINE-' + runId;
  const webTool = 'SYN-INT-WEB-SEARCH-' + runId;
  const pubmedTool = 'SYN-INT-PUBMED-SEARCH-' + runId;
  const evalLeakRef = 'SYN-INT-EVAL-LEAK-REF-' + runId;
  const evalLeakTool = 'SYN-INT-EVAL-LEAK-TOOL-' + runId;
  let generatorSessionId = null;
  let evaluatedSessionId = null;

  try {
    const generatorResult = await runTask({
      prompt: '请调用上下文访问控制工具绑定当前合成会话，并在绑定完成后简短确认。',
      responsese: [],
      responses: [
        {
          tool: CONTROL_TOOL,
          arguments: {
            action: 'bind',
            role: GENERATOR_ROLE,
            caseSummary: summary,
            referenceDecision: reference,
            searchTools: [webTool, pubmedTool]
          }
        },
        '绑定已完成。'
      ]
    });
    assert.ok(Array.isArray(generatorResult.requests), 'runTask must return a requests array');
    assert.ok(Array.isArray(generatorResult.events), 'runTask must return an events array');
    assert.ok(generatorResult.requests.length >= 2, 'generator round must produce at least two requests');
    const generatorPayload = findToolPayload(generatorResult, assert, CONTROL_TOOL);
    assert.equal(generatorPayload.ok, true, 'generator bind tool must succeed in real round');
    assert.ok(typeof generatorPayload.sessionId === 'string' && generatorPayload.sessionId.length > 0, 'generator bind must return sessionId');
    generatorSessionId = generatorPayload.sessionId;
    assert.equal(generatorPayload.role, GENERATOR_ROLE);

    const generatorBefore = requestSystemText(generatorResult.requests[0]);
    assert.equal(generatorBefore.includes(MARKER_PREFIX), false, 'before binding, generator session must render no AIRG section');
    const generatorSystem = laterSystemText(generatorResult.requests, 1);
    assert.ok(generatorSystem.includes(GENERATOR_MARKER), 'real generator round must inject generator role view');
    assert.ok(generatorSystem.includes(summary), 'real generator system prompt must contain case summary');
    assert.ok(generatorSystem.includes(reference), 'real generator system prompt must contain synthetic reference decision');
    assert.ok(generatorSystem.includes(webTool), 'real generator system prompt must contain declared web search tool');
    assert.ok(generatorSystem.includes(pubmedTool), 'real generator system prompt must contain declared PubMed search tool');
    assert.ok(generatorSystem.includes('[合成参考决策'), 'real generator system prompt must contain reference header');
    assert.ok(generatorSystem.includes('[检索依据要求]'), 'real generator system prompt must contain search grounding requirement');
    assert.ok(generatorSystem.includes('[rubric 生成要求]'), 'real generator system prompt must contain rubrics generation instruction');
    assert.equal(generatorSystem.includes(EVALUATED_MARKER), false, 'generator system prompt must not contain evaluated role view');

    const evaluatedResult = await runTask({
      prompt: '请调用上下文访问控制工具绑定当前合成会话为评估侧，并在绑定完成后简短确认。',
      responses: [
        {
          tool: CONTROL_TOOL,
          arguments: {
            action: 'bind',
            role: EVALUATED_ROLE,
            caseSummary: summary,
            pipelineResources: [pipelineResource],
            referenceDecision: evalLeakRef,
            searchTools: [evalLeakTool]
          }
        },
        '绑定已完成。'
      ]
    });
    assert.ok(Array.isArray(evaluatedResult.requests), 'evaluated runTask must return a requests array');
    assert.ok(Array.isArray(evaluatedResult.events), 'evaluated runTask must return an events array');
    assert.ok(evaluatedResult.requests.length >= 2, 'evaluated round must produce at least two requests');
    const evaluatedPayload = findToolPayload(evaluatedResult, assert, CONTROL_TOOL);
    assert.equal(evaluatedPayload.ok, true, 'evaluated bind tool must succeed in real round');
    assert.ok(typeof evaluatedPayload.sessionId === 'string' && evaluatedPayload.sessionId.length > 0, 'evaluated bind must return sessionId');
    evaluatedSessionId = evaluatedPayload.sessionId;
    assert.equal(evaluatedPayload.role, EVALUATED_ROLE);
    assert.notEqual(evaluatedSessionId, generatorSessionId, 'role sessions must be isolated');

    const evaluatedBefore = requestSystemText(evaluatedResult.requests[0]);
    assert.equal(evaluatedBefore.includes(MARKER_PREFIX), false, 'before evaluated binding, session must render no AIRG section');
    const evaluatedSystem = laterSystemText(evaluatedResult.requests, 1);
    assert.ok(evaluatedSystem.includes(EVALUATED_MARKER), 'real evaluated round must inject evaluated role view');
    assert.ok(evaluatedSystem.includes(summary), 'real evaluated system prompt must contain case summary');
    assert.ok(evaluatedSystem.includes(pipelineResource), 'real evaluated system prompt must contain pipeline resource');
    assert.ok(evaluatedSystem.includes('流水线资源:'), 'real evaluated system prompt must contain pipeline resource section');
    assert.equal(evaluatedSystem.includes(reference), false, 'evaluated system prompt must not contain generator reference decision');
    assert.equal(evaluatedSystem.includes(webTool), false, 'evaluated system prompt must not contain generator web search tool');
    assert.equal(evaluatedSystem.includes(pubmedTool), false, 'evaluated system prompt must not contain generator PubMed search tool');
    assert.equal(evaluatedSystem.includes(evalLeakRef), false, 'evaluated bind must not inject supplied reference decision');
    assert.equal(evaluatedSystem.includes(evalLeakTool), false, 'evaluated bind must not inject supplied search tool list');
    assert.equal(evaluatedSystem.includes(GENERATOR_MARKER), false, 'evaluated system prompt must not contain generator role view');
    assert.equal(evaluatedSystem.includes('[合成参考决策'), false, 'evaluated system prompt must not contain reference header');
    assert.equal(evaluatedSystem.includes('[检索依据要求]'), false, 'evaluated system prompt must not contain search requirement');
    assert.equal(evaluatedSystem.includes('[rubric 生成要求]'), false, 'evaluated system prompt must not contain generator instruction');
  } finally {
    if (generatorSessionId) {
      await safeControl(ctx, 'int-release-gen-' + runId, { action: 'release-session', sessionId: generatorSessionId });
    }
    if (evaluatedSessionId) {
      await safeControl(ctx, 'int-release-eval-' + runId, { action: 'release-session', sessionId: evaluatedSessionId });
    }
  }
}
