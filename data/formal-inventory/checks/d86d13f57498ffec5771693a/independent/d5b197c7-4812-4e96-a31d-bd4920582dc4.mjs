// LOCKED: false
/**
 * Independent acceptance for the DxDirector-style step-loop orchestration extension.
 * Validates the *declared* mechanisms against the real installed plugin:
 *  - deep-thinking -> question -> LLM/EXTERNAL classification and self-answer/suspend/resume
 *  - termination on declared sufficiency / step cap, and numbered final summary
 *  - minimize-external-intervention strategy scoring
 *  - duplicate-question and over-step diagnostics
 *  - ctx.provide service + live step state entering the real assembled prompt
 * The plugin does not implement AgentFactory and does not replace the native agent loop;
 * it is validated as a native-Agent extension, not as a ReAct replacement.
 */

function readService(ctx) {
  if (!ctx || !ctx.reflect || typeof ctx.reflect.get !== 'function') return undefined;
  try {
    return ctx.reflect.get('dxdStepLoop');
  } catch {
    return undefined;
  }
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  const parts = [];
  if (request && typeof request.system === 'string') parts.push(request.system);
  for (const message of messages) {
    const text = contentText(message && message.content);
    if (text) parts.push(text);
  }
  return parts.join('\n');
}

async function assembledPrompt(ctx) {
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled.sections) ? assembled.sections : [];
  const contexts = Array.isArray(assembled.contexts) ? assembled.contexts : [];
  const text = [
    ...sections.map((s) => (s && typeof s.text === 'string' ? s.text : '')),
    ...contexts.map((c) => (c && typeof c.text === 'string' ? c.text : '')),
  ].join('\n');
  return { sections, contexts, text };
}

function expectThrow(fn, label) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error(`expected a real failure: ${label}`);
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'orchestration', 'role must be orchestration');
  assert.ok(ctx && ctx.systemPrompt, 'real host ctx with systemPrompt is required');

  const svc = readService(ctx);
  assert.ok(svc, 'dxdStepLoop must be published through ctx.provide');
  for (const method of ['create', 'get', 'list', 'classify', 'score', 'summarize', 'render']) {
    assert.equal(typeof svc[method], 'function', `dxdStepLoop.${method} must be callable`);
  }

  // ---- Mechanism 1/2: EXTERNAL step suspends, blocks completion, resumes with real result ----
  const goal = `runtime-goal-47c1: ${entryId || 'entry'}`;
  const loop = svc.create({ goal });
  const externalStep = loop.beginStep({
    thinking: 'known: vague complaint only. goal: rule out electrolyte emergency.',
    question: 'order serum potassium panel',
    kind: 'EXTERNAL',
  });
  assert.equal(externalStep.kind, 'EXTERNAL');
  assert.equal(externalStep.index, 1);
  assert.equal(loop.snapshot().status, 'awaiting-external');

  const blockedComplete = expectThrow(() => loop.complete({}), 'completion during pending external request');
  assert.match(String(blockedComplete.message), /awaiting external/i);
  const blockedSelfAnswer = expectThrow(
    () => loop.answerLlm({ answer: 'pretend lab result' }),
    'answering while the loop is suspended on an external request',
  );
  assert.match(String(blockedSelfAnswer.message), /awaiting-external/i);

  const pendingId = loop.snapshot().pendingExternal.id;
  assert.ok(pendingId, 'an external request id must be issued while suspended');

  const promptRunning = await assembledPrompt(ctx);
  const section = promptRunning.sections.find((s) => s && s.name === 'dxd-step-loop');
  assert.ok(section, 'dxd-step-loop section must be present in the real assembly');
  assert.ok(promptRunning.text.includes(goal), 'live loop goal must enter assembled prompt');
  assert.ok(
    promptRunning.text.includes('order serum potassium panel'),
    'pending external request must enter assembled prompt',
  );
  assert.ok(promptRunning.text.includes('awaiting-external'), 'live loop status must enter assembled prompt');

  loop.resolveExternal({ requestId: pendingId, result: 'K+ 5.9 mmol/L' });
  assert.equal(loop.snapshot().status, 'running', 'resolving the external request must resume the loop');

  // The recorded EXTERNAL step is still not a self-answerable LLM step after resume.
  const kindBlocked = expectThrow(
    () => loop.answerLlm({ answer: 'pretend lab result' }),
    'self-answering an already resolved EXTERNAL step',
  );
  assert.match(String(kindBlocked.message), /not an LLM step/i);

  // Different live state -> different model-visible prompt (no dangling pending request).
  const promptResumed = await assembledPrompt(ctx);
  assert.ok(
    !promptResumed.text.includes('Pending external request: order serum potassium panel'),
    'resolved external request must leave the active prompt',
  );
  assert.ok(promptResumed.text.includes(goal), 'active loop must stay visible after resume');

  // ---- Mechanism 1/3: LLM step self-answer + numbered final summary on declared sufficiency ----
  const llmStep = loop.beginStep({
    thinking: 'known: K+ 5.9 mmol/L. goal: interpret the abnormality.',
    question: 'does K+ 5.9 mmol/L imply hyperkalemia risk',
    kind: 'LLM',
  });
  assert.equal(llmStep.kind, 'LLM');
  assert.equal(llmStep.index, 2);
  assert.equal(llmStep.answer, null, 'a fresh step must start unanswered');
  loop.answerLlm({ answer: 'yes: hyperkalemia with arrhythmia risk' });
  const done = loop.complete({});
  assert.equal(done.steps, 2);
  assert.match(done.summary, /\[Step 1\]\[EXTERNAL\]/);
  assert.match(done.summary, /\[Step 2\]\[LLM\]/);
  assert.ok(done.summary.includes('order serum potassium panel'));
  assert.ok(done.summary.includes('hyperkalemia with arrhythmia risk'));
  assert.equal(loop.snapshot().status, 'completed');
  const duplicateComplete = expectThrow(() => loop.complete({}), 'completing a finished loop twice');
  assert.match(String(duplicateComplete.message), /already completed/i);

  const promptCompleted = await assembledPrompt(ctx);
  assert.ok(
    !promptCompleted.text.includes(goal),
    'completed loop must be dropped from the active prompt section',
  );

  // ---- Mechanism 3: minimize external intervention scoring ----
  assert.equal(svc.score({ correct: true, externalRequests: 0 }), 1);
  const one = svc.score({ correct: true, externalRequests: 1 });
  const three = svc.score({ correct: true, externalRequests: 3 });
  assert.ok(one > three, 'more external requests must score lower at equal correctness');
  assert.equal(svc.score({ correct: false, externalRequests: 0 }), 0);
  assert.equal(svc.score({ correct: false, externalRequests: 3 }), 0, 'incorrect strategy must score 0');
  const badGamma = expectThrow(
    () => svc.score({ correct: true, externalRequests: 1, gamma: 1 }),
    'gamma must be > 1',
  );
  assert.match(String(badGamma.message), /gamma/i);

  // ---- Mechanism 4: classification (hint -> EXTERNAL, default LLM, explicit override, rejection) ----
  assert.equal(svc.classify('Please  ORDER a Blood Test', { externalHints: ['blood test'] }).kind, 'EXTERNAL');
  assert.equal(svc.classify('explain the pathophysiology', { externalHints: ['blood test'] }).kind, 'LLM');
  assert.equal(
    svc.classify('anything at all', { kind: 'LLM', externalHints: ['anything'] }).kind,
    'LLM',
    'explicit kind must override hint matching',
  );
  const rejectedQuestion = expectThrow(() => svc.classify('', {}), 'empty question must be rejected');
  assert.match(String(rejectedQuestion.message), /non-empty/i);

  // ---- Mechanism 4: duplicate-question termination diagnostic ----
  const repeatLoop = svc.create({ goal: 'runtime-goal-92ab: duplicate question probe' });
  const maxRepeat = repeatLoop.limits.maxRepeat;
  assert.ok(Number.isInteger(maxRepeat) && maxRepeat >= 1, 'loop must expose its repeat limit');
  let repeatStop = null;
  for (let attempt = 0; attempt <= maxRepeat; attempt += 1) {
    try {
      repeatLoop.beginStep({ thinking: `t${attempt}`, question: 'repeat identical question', kind: 'LLM' });
      repeatLoop.answerLlm({ answer: `a${attempt}` });
    } catch (error) {
      repeatStop = error;
      break;
    }
  }
  assert.ok(repeatStop, 'repeating the same question beyond the limit must terminate the loop');
  assert.match(String(repeatStop.message), /repeated-question/);
  const repeatSnapshot = repeatLoop.snapshot();
  assert.equal(repeatSnapshot.status, 'running');
  assert.ok(
    repeatSnapshot.diagnostics.some((d) => d && d.code === 'stop-before-step' && d.detail === 'repeated-question'),
    'repeated-question must be recorded as a diagnostic',
  );
  assert.equal(repeatSnapshot.stepCount, maxRepeat, 'the rejected extra step must not be recorded');
  repeatLoop.abort({ reason: 'runtime check cleanup' });

  // ---- Mechanism 4: step-cap termination diagnostic ----
  const capLoop = svc.create({ goal: 'runtime-goal-5d3e: step cap probe' });
  const maxSteps = capLoop.limits.maxSteps;
  assert.ok(Number.isInteger(maxSteps) && maxSteps >= 1, 'loop must expose its step limit');
  for (let i = 0; i < maxSteps; i += 1) {
    capLoop.beginStep({ thinking: `t${i}`, question: `distinct question ${i}`, kind: 'LLM' });
    capLoop.answerLlm({ answer: `answer ${i}` });
  }
  const capStop = expectThrow(
    () => capLoop.beginStep({ thinking: 't', question: 'one step too many', kind: 'LLM' }),
    'exceeding the step cap',
  );
  assert.match(String(capStop.message), /max-steps/);
  assert.ok(
    capLoop.snapshot().diagnostics.some((d) => d && d.detail === 'max-steps'),
    'max-steps must be recorded as a diagnostic',
  );
  assert.equal(capLoop.snapshot().stepCount, maxSteps);
  capLoop.abort({ reason: 'runtime check cleanup' });

  // No probe loop may leak into the prompt after cleanup.
  const finalPrompt = await assembledPrompt(ctx);
  assert.ok(
    !finalPrompt.text.includes('runtime-goal-92ab') && !finalPrompt.text.includes('runtime-goal-5d3e'),
    'aborted probe loops must not remain active in the prompt',
  );
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'orchestration', 'role must be orchestration');
  assert.equal(typeof runTask, 'function', 'runTask must be provided by the harness');
  assert.ok(ctx && ctx.systemPrompt, 'real host ctx with systemPrompt is required');

  const svc = readService(ctx);
  assert.ok(svc, 'dxdStepLoop must be published in the fresh integration profile');

  // ===================== Phase 1: EXTERNAL step awaits a real host turn =====================
  const goal1 = 'integration-goal-7b21: chest pain triage';
  const pendingQuestion = 'order 12-lead ECG';
  let loop1 = null;

  const first = await runTask({
    prompt: '继续用步进编排推进胸痛诊断。',
    responses: ['已记录待执行的外部检查请求。'],
    before: async (agent) => {
      assert.ok(agent, 'runTask must provide the real agent to before()');
      loop1 = svc.create({ goal: goal1 });
      const step = loop1.beginStep({
        thinking: 'known: vague chest pain. goal: exclude acute coronary syndrome.',
        question: pendingQuestion,
        kind: 'EXTERNAL',
      });
      assert.equal(step.kind, 'EXTERNAL');
      assert.equal(loop1.snapshot().status, 'awaiting-external');
      const assembled = await assembledPrompt(ctx);
      assert.ok(assembled.text.includes(goal1), 'pending loop goal must be assembled before the turn');
      assert.ok(
        assembled.text.includes(`Pending external request: ${pendingQuestion}`),
        'pending external request must be assembled before the turn',
      );
    },
    after: async (agent, result) => {
      assert.ok(agent, 'runTask must provide the real agent to after()');
      assert.ok(Array.isArray(result.requests) && result.requests.length >= 1, 'a real model request is required');
      assert.ok(Array.isArray(result.events), 'real session events are required');

      // The live loop state actually reached the real model-visible request.
      const latest = result.requests[result.requests.length - 1];
      const visible = requestText(latest);
      assert.ok(visible.includes(goal1), 'model request must carry the live loop goal');
      assert.ok(visible.includes(pendingQuestion), 'model request must carry the pending external request');
      assert.ok(visible.includes('awaiting-external'), 'model request must carry the live loop status');
      assert.ok(
        visible.includes('继续用步进编排推进胸痛诊断。'),
        'the real user prompt must be present in its own request',
      );

      // Real user input counting must distinguish host runtime-context messages.
      const userEvents = result.events.filter((e) => e && e.type === 'user/message');
      assert.ok(userEvents.length >= 1, 'the turn must record a real user message event');
      const surfaceEligible = userEvents.filter((e) => {
        const source = e.data && e.data.source;
        return !(source && source.kind === 'runtime-context');
      });
      assert.ok(surfaceEligible.length >= 1, 'real user input must be counted apart from runtime context');

      const assistantEvents = result.events.filter((e) => e && e.type === 'assistant/message');
      assert.ok(assistantEvents.length >= 1, 'a real assistant message event is required');
      const assistantText = assistantEvents
        .map((e) => contentText(e.data && e.data.message && e.data.message.content))
        .join('\n');
      assert.ok(
        assistantText.includes('已记录待执行的外部检查请求。'),
        'the deterministic assistant response must be persisted in the session events',
      );

      // The awaiting state is still real after the turn; the caller then supplies the external result.
      assert.equal(loop1.snapshot().status, 'awaiting-external');
      const pending = loop1.snapshot().pendingExternal;
      assert.ok(pending && pending.id, 'a real pending external request must remain resolvable');
      loop1.resolveExternal({ requestId: pending.id, result: 'ECG: ST elevation in II, III, aVF' });
      assert.equal(loop1.snapshot().status, 'running');
      loop1.beginStep({
        thinking: 'known: inferior ST elevation. goal: confirm the diagnosis.',
        question: 'does ST elevation indicate acute inferior myocardial infarction',
        kind: 'LLM',
      });
      loop1.answerLlm({ answer: 'yes: acute inferior STEMI' });
      const summary = loop1.complete({});
      assert.match(summary.summary, /\[Step 1\]\[EXTERNAL\]/);
      assert.match(summary.summary, /\[Step 2\]\[LLM\]/);

      // Different live state must produce a different real assembled prompt.
      const assembledAfter = await assembledPrompt(ctx);
      assert.ok(
        !assembledAfter.text.includes(`Pending external request: ${pendingQuestion}`),
        'the resolved external request must no longer be pending in the real prompt',
      );
      assert.ok(!assembledAfter.text.includes(goal1), 'the completed loop must leave the active prompt');
    },
  });
  assert.ok(first && Array.isArray(first.requests), 'runTask must return real requests');
  assert.ok(first.requests.length <= 64, 'deterministic response sequence must stay bounded');

  // ===================== Phase 2: an LLM step runs without external suspension =====================
  const goal2 = 'integration-goal-3fa9: anemia workup';
  let loop2 = null;
  const second = await runTask({
    prompt: '用步进编排检查当前 LLM 可自答的步骤。',
    responses: ['当前步骤无需外部操作。'],
    before: async (agent) => {
      assert.ok(agent, 'runTask must provide the real agent to before()');
      loop2 = svc.create({ goal: goal2 });
      const step = loop2.beginStep({
        thinking: 'known: fatigue and pallor. goal: choose the next self-answerable question.',
        question: 'which broad differential fits fatigue with pallor',
        kind: 'LLM',
      });
      assert.equal(step.kind, 'LLM');
      const assembled = await assembledPrompt(ctx);
      assert.ok(assembled.text.includes(goal2), 'active LLM loop goal must be assembled');
      assert.ok(assembled.text.includes('Steps taken: 1'), 'live step count must be assembled');
      assert.ok(
        !assembled.text.includes('Pending external request:'),
        'an LLM step must not fabricate an external request',
      );
    },
    after: async (agent, result) => {
      assert.ok(agent, 'runTask must provide the real agent to after()');
      assert.ok(result.requests.length >= 1);
      const visible = requestText(result.requests[result.requests.length - 1]);
      assert.ok(visible.includes(goal2), 'model request must carry the second live loop goal');
      assert.ok(visible.includes('Steps taken: 1'), 'model request must carry the live step count');
      assert.ok(visible.includes('Status: running'), 'model request must carry the running status');

      // Scheduling difference: a running LLM step accepts a self-answer, an EXTERNAL one did not.
      assert.equal(loop2.snapshot().status, 'running');
      loop2.answerLlm({ answer: 'anemia, chronic disease, or nutritional deficiency' });
      const summary = loop2.complete({});
      assert.match(summary.summary, /\[Step 1\]\[LLM\]/);
      assert.ok(summary.summary.includes('anemia, chronic disease, or nutritional deficiency'));
    },
  });
  assert.ok(second && Array.isArray(second.requests), 'runTask must return real requests');
  assert.ok(second.requests.length <= 64, 'deterministic response sequence must stay bounded');
}