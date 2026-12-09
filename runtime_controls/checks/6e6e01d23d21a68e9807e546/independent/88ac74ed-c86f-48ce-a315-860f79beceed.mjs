// LOCKED: false
/**
 * Independent host-behavior acceptance check for the CellAgent hierarchical
 * orchestration entry.
 *
 * The check uses only public DSH services:
 *   - ctx.agents.create / get / resume   (real AgentFactory publication)
 *   - ctx.systemPrompt.assemble          (live section rendering)
 *   - ctx.tools.definitions / execute    (real tool contracts)
 *   - ctx.sessionQuery.readSession       (native replay validation)
 *   - runTask                            (real model turns, deterministic replies)
 *
 * It does not import plugin internals, does not build a mock ctx, and never
 * fabricates native session events.
 */

const PLUGIN_SECTION = /cellagent/i;
const TASK_PROMPT = 'Analyze the single-cell RNA-seq matrix and annotate cell types with the CellAgent pipeline.';
const PREP_CODE = 'FINAL_CODE_PREP';
const ANNOTATE_CODE = 'FINAL_CODE_ANNOTATE';
const FALLBACK_CODE = 'FALLBACK_SOLUTION';
const BUDGET_CODE = 'BUDGET_SOLUTION';
const REPEAT_COMMAND = "printf 'repeat-probe'";

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (block && typeof block.text === 'string') return block.text;
      return '';
    })
    .join('');
}

function messageText(message) {
  return message && typeof message === 'object' ? textOfContent(message.content) : '';
}

/** user/message stores the UserMessage directly; other message events store .message. */
function eventData(event) {
  return event && typeof event.data === 'object' && event.data !== null ? event.data : event;
}

function eventMessageText(event) {
  const data = eventData(event);
  if (event.type === 'user/message') return messageText(data);
  return messageText(data && data.message);
}

/** Only messages[].content text blocks; never recurse through the whole request. */
function requestText(request, roles) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages
    .filter((message) => !roles || roles.includes(message.role))
    .map(messageText)
    .join('\n');
}

function occurrences(text, needle) {
  if (!text || !needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at < 0) return count;
    count += 1;
    from = at + needle.length;
  }
}

function brief(value) {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return String(text).slice(0, 400);
  } catch {
    return String(value);
  }
}

async function settle(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function pluginSection(ctx, agent) {
  // `scope` is the real ScopeKey; `agent` is the same complete live Agent and is
  // forwarded for section renderers that read the agent explicitly.
  const assembly = await ctx.systemPrompt.assemble({ scope: agent, agent });
  const sections = Array.isArray(assembly && assembly.sections) ? assembly.sections : [];
  return {
    assembly,
    sections: sections.filter(
      (section) => section && typeof section.name === 'string' && PLUGIN_SECTION.test(section.name),
    ),
  };
}

async function assertPluginSection(ctx, assert, agent, label) {
  const { assembly, sections } = await pluginSection(ctx, agent);
  assert.ok(assembly && Array.isArray(assembly.sections), `${label}: assemble() must return a sections array`);
  assert.equal(
    sections.length,
    1,
    `${label}: expected exactly one /cellagent/i system-prompt section, found ${sections.length}`,
  );
  assert.equal(typeof sections[0].text, 'string', `${label}: the plugin section must render text`);
  assert.ok(sections[0].text.trim().length > 0, `${label}: the plugin section must not be empty`);
  return sections[0].text;
}

/**
 * Inspect a real session log for the native lifecycle and replay contract.
 * Returns a problems list instead of throwing so the caller can report every
 * violation in one diagnostic message.
 */
function inspectNativeEvents(events, { prompt, expectedRequests, expectedToolCalls, toolName }) {
  const problems = [];
  const counts = {};
  if (!Array.isArray(events) || events.length === 0) {
    return { problems: ['no session events were recorded for the turn'], counts, steps: 0, calls: 0, results: 0 };
  }

  const indexed = events.map((event, index) => ({ event, index }));
  for (const { event } of indexed) {
    counts[event.type] = (counts[event.type] || 0) + 1;
  }
  const byType = (type) => indexed.filter(({ event }) => event.type === type);
  const starts = byType('step/start');
  const ends = byType('step/end');
  const headers = byType('request/header');
  const assistants = byType('assistant/message');
  const calls = byType('tool/call');
  const results = byType('tool/result');
  const users = byType('user/message');
  const systems = byType('system/message');
  const turnStarts = byType('turn/start');
  const turnEnds = byType('turn/end');

  for (let i = 0; i < events.length; i += 1) {
    if (typeof events[i].seq !== 'number') {
      problems.push(`event ${i} (${events[i].type}) has no numeric seq`);
      break;
    }
    if (i > 0 && events[i].seq !== events[i - 1].seq + 1) {
      problems.push(`event seq is not contiguous at index ${i}: ${events[i - 1].seq} -> ${events[i].seq}`);
      break;
    }
  }

  if (turnStarts.length !== 1) problems.push(`expected 1 turn/start, found ${turnStarts.length}`);
  if (turnEnds.length !== 1) problems.push(`expected 1 turn/end, found ${turnEnds.length}`);
  if (turnEnds.length === 1) {
    const reason = eventData(turnEnds[0].event).reason;
    if (!reason || reason.kind !== 'completed') {
      problems.push(`turn/end reason is ${brief(reason)}, expected {kind:"completed"}`);
    }
  }

  if (starts.length === 0) problems.push('no step/start was recorded');
  if (starts.length !== ends.length) {
    problems.push(`step/start (${starts.length}) and step/end (${ends.length}) counts differ`);
  }
  if (starts.length !== expectedRequests) {
    problems.push(`expected ${expectedRequests} step/start (one per model request), found ${starts.length}`);
  }
  if (headers.length !== expectedRequests) {
    problems.push(`expected ${expectedRequests} request/header events, found ${headers.length}`);
  }
  if (assistants.length !== expectedRequests) {
    problems.push(`expected ${expectedRequests} assistant/message events, found ${assistants.length}`);
  }

  const keyOf = (data) => `${data.turn}:${data.step}`;
  const endByKey = new Map(ends.map((entry) => [keyOf(eventData(entry.event)), entry]));
  const assistantByKey = new Map();
  for (const entry of assistants) {
    const key = keyOf(eventData(entry.event));
    const list = assistantByKey.get(key) || [];
    list.push(entry);
    assistantByKey.set(key, list);
  }

  for (const start of starts) {
    const data = eventData(start.event);
    const key = keyOf(data);
    const end = endByKey.get(key);
    if (!end || end.index < start.index) {
      problems.push(`step ${key} has no matching step/end after its start`);
      continue;
    }

    const inStep = (entry) => entry.index > start.index && entry.index < end.index;
    const stepAssistants = (assistantByKey.get(key) || []).filter(inStep);
    if (stepAssistants.length !== 1) {
      problems.push(`step ${key} must have exactly one assistant/message, found ${stepAssistants.length}`);
    }
    for (const assistant of stepAssistants) {
      const assistantData = eventData(assistant.event);
      if (!assistantData.message || assistantData.message.role !== 'assistant') {
        problems.push(`step ${key} assistant/message is not an assistant message`);
      }
      if (!Array.isArray(assistantData.stream) || assistantData.stream.length === 0) {
        problems.push(`step ${key} assistant/message has no durable model stream`);
      }
    }

    const stepHeaders = headers.filter(inStep);
    if (stepHeaders.length !== 1) {
      problems.push(`step ${key} must have exactly one request/header, found ${stepHeaders.length}`);
    }
    for (const header of stepHeaders) {
      const headerData = eventData(header.event);
      if (!['initial', 'resume', 'change', 'series'].includes(headerData.reason)) {
        problems.push(`step ${key} request/header reason is ${brief(headerData.reason)}`);
      }
      const config = headerData.header && headerData.header.config;
      if (
        !config ||
        typeof config.provider !== 'string' ||
        config.provider.length === 0 ||
        typeof config.model !== 'string' ||
        config.model.length === 0
      ) {
        problems.push(`step ${key} request/header does not record provider/model config`);
      }
    }

    const stepResults = results.filter(inStep);
    for (const result of stepResults) {
      if (result.index < start.index) {
        problems.push(`step ${key} has a tool/result before its step/start`);
      }
    }
    const lastToolIndex = stepResults.reduce((max, entry) => Math.max(max, entry.index), -1);
    if (lastToolIndex > end.index) {
      problems.push(`step ${key} tool/result appears after its step/end`);
    }
  }

  const firstStart = starts[0];
  const firstEnd = firstStart ? endByKey.get(keyOf(eventData(firstStart.event))) : undefined;
  const inFirstStep = (entry) =>
    Boolean(firstStart && firstEnd && entry.index > firstStart.index && entry.index < firstEnd.index);
  if (firstStart) {
    if (!systems.some(inFirstStep)) {
      problems.push('first step has no system/message for the rendered system prompt');
    }
  }
  if (systems.length === 0) {
    problems.push('no system/message event was recorded');
  }

  const humans = users.filter(({ event }) => {
    const data = eventData(event);
    return data.source && data.source.kind === 'user';
  });
  if (humans.length !== 1) {
    problems.push(
      `expected exactly 1 user/message with source.kind="user" (the real human prompt), found ${humans.length}`,
    );
  } else {
    const humanText = eventMessageText(humans[0].event);
    if (!humanText.includes(prompt)) {
      problems.push('the human user/message does not contain the task prompt verbatim');
    }
    if (starts.length > 0 && !starts.some((start) => {
      const end = endByKey.get(keyOf(eventData(start.event)));
      return Boolean(end && humans[0].index > start.index && humans[0].index < end.index);
    })) {
      problems.push('the human user/message is outside every step lifecycle');
    }
    if (systems.length > 0 && systems[0].index > humans[0].index) {
      problems.push('system/message does not precede the first human user/message');
    }
  }

  const exactPrompt = users.filter(({ event }) => eventMessageText(event).trim() === prompt.trim());
  if (exactPrompt.length !== 1) {
    problems.push(`expected exactly 1 user/message whose content is the unchanged task prompt, found ${exactPrompt.length}`);
  }

  if (calls.length !== expectedToolCalls) {
    problems.push(`expected ${expectedToolCalls} tool/call events, found ${calls.length}`);
  }
  if (results.length !== calls.length) {
    problems.push(`tool/call (${calls.length}) and tool/result (${results.length}) counts differ`);
  }
  for (let i = 0; i < Math.min(calls.length, results.length); i += 1) {
    const call = calls[i];
    const result = results[i];
    const callData = eventData(call.event);
    const resultData = eventData(result.event);
    if (result.index < call.index) {
      problems.push(`tool/result ${i} precedes its tool/call`);
    }
    if (typeof callData.name !== 'string' || callData.name !== toolName) {
      problems.push(`tool/call ${i} name is ${brief(callData.name)}, expected ${toolName}`);
    }
    if (typeof callData.arguments !== 'string') {
      problems.push(`tool/call ${i} arguments must be the raw JSON string`);
    } else if (toolName === 'bash') {
      try {
        const args = JSON.parse(callData.arguments);
        if (typeof args.command !== 'string' || args.command.length === 0) {
          problems.push(`tool/call ${i} bash arguments have no command`);
        }
        if (typeof args.description !== 'string' || args.description.length === 0) {
          problems.push(`tool/call ${i} bash arguments have no description`);
        }
      } catch (error) {
        problems.push(`tool/call ${i} arguments are not valid JSON: ${brief(error && error.message)}`);
      }
    }
    const resultMessage = resultData.message;
    if (resultMessage && resultMessage.isError === true) {
      problems.push(`tool/result ${i} reports isError=true`);
    }
    if (expectedToolCalls > 0 && !eventMessageText(result.event).includes('repeat-probe')) {
      problems.push(`tool/result ${i} does not contain the real bash output "repeat-probe"`);
    }
  }

  return {
    problems,
    counts,
    steps: starts.length,
    calls: calls.length,
    results: results.length,
    headers: headers.length,
    assistants: assistants.length,
  };
}

async function assertNativeReplay(ctx, assert, agent, events, options, label) {
  const inspection = inspectNativeEvents(events, options);
  let replayError = null;
  let snapshot = null;
  try {
    snapshot = await settle(ctx.sessionQuery.readSession(agent.session.id), 15000, 'ctx.sessionQuery.readSession');
  } catch (error) {
    replayError = error;
  }

  assert.equal(
    inspection.problems.length,
    0,
    `${label}: native session lifecycle/replay violations:\n- ${inspection.problems.join('\n- ')}\n` +
      `observed counts: ${brief(inspection.counts)}`,
  );
  assert.ok(
    !replayError,
    `${label}: ctx.sessionQuery.readSession rejected the session log: ` +
      `${brief(replayError && (replayError.stack || replayError.message))}`,
  );
  assert.ok(snapshot && Array.isArray(snapshot.events), `${label}: readSession must return snapshot.events`);
  assert.equal(
    snapshot.session && snapshot.session.id,
    agent.session.id,
    `${label}: replayed session id must equal the live session id`,
  );
  assert.ok(
    snapshot.inheritedEventCount === 0,
    `${label}: fresh session must not inherit events, got ${snapshot.inheritedEventCount}`,
  );
  assert.ok(
    snapshot.events.length >= events.length,
    `${label}: replay lost events (${snapshot.events.length} < ${events.length})`,
  );
  assert.equal(
    snapshot.events[events.length - 1].seq,
    events[events.length - 1].seq,
    `${label}: replay must contain the live session tail`,
  );
  return snapshot;
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration', 'entry must publish the orchestration role');

  for (const method of ['create', 'resume', 'get']) {
    assert.equal(typeof ctx.agents[method], 'function', `ctx.agents.${method} must be a real registry method`);
  }
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'ctx.systemPrompt.assemble must be available');

  const sessionId = `independent-runtime-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const cwd = process.cwd();
  let handle = null;
  try {
    handle = await settle(
      ctx.agents.create({ sessionId, meta: { cwd } }),
      20000,
      'ctx.agents.create',
    );
    assert.ok(handle && handle.agent, 'agents.create must return a live Agent handle');
    assert.equal(typeof handle.dispose, 'function', 'agents.create must return a dispose capability');
    const agent = handle.agent;

    assert.equal(agent.id, sessionId, 'the Agent id must equal the live session id');
    assert.ok(agent.session, 'the Agent must own a real Session');
    assert.equal(agent.session.id, sessionId, 'agent.session.id must equal the registry id');
    assert.equal(agent.session.header && agent.session.header.cwd, cwd, 'session.header.cwd must be the real cwd');
    assert.equal(typeof agent.session.append, 'function', 'the Agent session must accept native append');
    assert.ok(agent.ctx, 'the Agent must expose its scoped ctx');
    assert.ok(agent.options && typeof agent.options === 'object', 'the Agent must expose live options');
    assert.ok(agent.model && typeof agent.model === 'object', 'the Agent must expose a live model');
    assert.ok(agent.inbox && typeof agent.inbox === 'object', 'the Agent must expose its inbox');

    for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
      assert.equal(typeof agent[method], 'function', `Agent.${method} must be a real SDK method`);
    }
    assert.ok(typeof agent.status === 'string' || (agent.status && typeof agent.status.kind === 'string'),
      'Agent.status must expose a real status');
    assert.equal(ctx.agents.get(sessionId)?.id, agent.id, 'agents.get must return the published Agent');

    await settle(agent.whenIdle(), 15000, 'agent.whenIdle');

    const planningText = await assertPluginSection(ctx, assert, agent, 'runtime');
    assert.match(planningText, /phase:\s*planning/i, 'runtime: initial phase must be planning');
    assert.match(planningText, /planner pending/i, 'runtime: initial plan must be pending before any turn');
    assert.match(planningText, /plan:/i, 'runtime: the state section must expose the plan');

    const missingResume = `independent-missing-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    let rejected = false;
    let resolvedHandle = null;
    try {
      resolvedHandle = await settle(
        ctx.agents.resume({ resumeSessionId: missingResume }),
        15000,
        'ctx.agents.resume(unknown session)',
      );
      rejected = false;
    } catch (error) {
      rejected = true;
    }
    if (resolvedHandle && typeof resolvedHandle.dispose === 'function') {
      await resolvedHandle.dispose();
    }
    assert.ok(rejected, 'agents.resume on an unknown persisted session must reject, not hang or publish an Agent');
    assert.equal(ctx.agents.get(missingResume), undefined, 'a rejected resume must not publish an Agent');
  } finally {
    if (handle && typeof handle.dispose === 'function') {
      await handle.dispose();
    }
  }
  assert.equal(ctx.agents.get(sessionId), undefined, 'dispose must unregister the Agent');
}

async function happyCase(ctx, assert, runTask) {
  const captured = {};
  const responses = [
    JSON.stringify({
      steps: [
        { id: 'normalize', title: 'Normalize matrix' },
        { id: 'annotate', title: 'Annotate clusters' },
      ],
    }),
    `${PREP_CODE} = adata.copy()\nprint("prepared")`,
    `${ANNOTATE_CODE} = adata.obs["cell_type"].value_counts()\nprint("annotated")`,
    'EVALUATOR_ACK_1',
    'FINAL_AGGREGATE_OK: prepared and annotated.',
    'EXTRA_ACK',
  ];

  await runTask({
    prompt: TASK_PROMPT,
    responses,
    before: async (agent) => {
      captured.agent = agent;
      captured.preText = await assertPluginSection(ctx, assert, agent, 'integration/happy before turn');
      assert.match(captured.preText, /phase:\s*planning/i, 'happy: pre-turn phase must be planning');
    },
    after: async (agent, { requests, events }) => {
      captured.requests = requests;
      captured.events = events;
      assert.equal(ctx.agents.get(agent.id)?.id, agent.id, 'happy: the turn must run on the published Agent');

      assert.ok(Array.isArray(requests) && requests.length >= 4 && requests.length <= 6,
        `happy: expected 4-6 real model requests, got ${requests.length}`);
      const texts = requests.map((request) => requestText(request));
      const userTexts = requests.map((request) => requestText(request, ['user']));
      assert.ok(texts[0].includes(TASK_PROMPT), 'happy: the first model request must carry the human task');
      assert.ok(!texts[0].includes('Normalize matrix'), 'happy: the planner request must not already contain plan steps');
      assert.ok(texts[0].includes('planner pending'), 'happy: the planner request must see the live planner-pending state');

      const prepAt = userTexts.findIndex((text, index) => index > 0 && text.includes('Normalize matrix'));
      const annotateAt = userTexts.findIndex((text, index) => index > 0 && text.includes('Annotate clusters'));
      assert.ok(prepAt > 0, 'happy: no executor request carried the first subtask title');
      assert.ok(annotateAt > prepAt, 'happy: the second subtask must be requested after the first');
      assert.ok(annotateAt < requests.length - 1, 'happy: the aggregate request must follow both subtasks');

      const prepSystem = requestText(requests[prepAt], ['system']);
      assert.equal(occurrences(prepSystem, PREP_CODE), 0,
        'happy: the first subtask request must not already contain its own final solution');
      const annotateContext = requestText(requests[annotateAt], ['system', 'user']);
      assert.equal(occurrences(annotateContext, PREP_CODE), 1,
        'happy: the second subtask must see the first solution exactly once in global memory');
      assert.ok(!annotateContext.includes(ANNOTATE_CODE),
        'happy: the second subtask must not see its own future solution');

      const lastIndex = requests.length - 1;
      const aggregateContext = requestText(requests[lastIndex], ['system', 'user']);
      assert.equal(occurrences(aggregateContext, PREP_CODE), 1,
        'happy: the aggregate step must see the first solution exactly once');
      assert.equal(occurrences(aggregateContext, ANNOTATE_CODE), 1,
        'happy: the aggregate step must see the second solution exactly once');
      assert.match(aggregateContext, /phase:\s*(aggregating|done)/i,
        'happy: the aggregate request must see the advanced orchestration phase');

      const finalText = await assertPluginSection(ctx, assert, agent, 'integration/happy after turn');
      assert.ok(finalText !== captured.preText, 'happy: the live section must change across the turn');
      assert.match(finalText, /phase:\s*done/i, 'happy: final phase must be done');
      assert.match(finalText, /stop-reason:\s*completed/i, 'happy: final stop reason must be completed');
      assert.match(finalText, /status:\s*terminal\s*\(done\)/i, 'happy: final status must be terminal');
      assert.ok(finalText.includes(PREP_CODE), 'happy: global memory must retain the first final solution');
      assert.ok(finalText.includes(ANNOTATE_CODE), 'happy: global memory must retain the second final solution');
      assert.ok(finalText.indexOf('Normalize matrix') < finalText.indexOf('Annotate clusters'),
        'happy: the final plan must preserve subtask order');

      await assertNativeReplay(ctx, assert, agent, events, {
        prompt: TASK_PROMPT,
        expectedRequests: requests.length,
        expectedToolCalls: 0,
        toolName: 'bash',
      }, 'happy');
    },
  });
}

async function fallbackCase(ctx, assert, runTask) {
  const responses = [
    'PLANNER_OUTPUT_WITHOUT_JSON',
    `${FALLBACK_CODE} = direct_execute(adata)`,
    `${FALLBACK_CODE} = direct_execute(adata) # retry-safe probe`,
    'FALLBACK_DONE',
  ];
  const captured = {};

  await runTask({
    prompt: TASK_PROMPT,
    responses,
    before: async (agent) => {
      captured.agent = agent;
      captured.preText = await assertPluginSection(ctx, assert, agent, 'integration/fallback before turn');
      assert.match(captured.preText, /planner pending/i, 'fallback: plan must be pending before the turn');
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 3 && requests.length <= 4,
        `fallback: expected 3-4 real model requests, got ${requests.length}`);
      const texts = requests.map((request) => requestText(request));
      assert.ok(texts[0].includes(TASK_PROMPT), 'fallback: first request must carry the task');
      const userTexts = requests.map((request) => requestText(request, ['user']));
      const executorAt = userTexts.findIndex((text, index) => index > 0 && /Execute the task directly/i.test(text));
      assert.ok(executorAt > 0, 'fallback: the malformed plan must still request the direct fallback step');

      const finalText = await assertPluginSection(ctx, assert, agent, 'integration/fallback after turn');
      assert.match(finalText, /plan-source:\s*fallback/i, 'fallback: plan source must be fallback');
      assert.match(finalText, /\[fallback-1\]\s*Execute the task directly/i,
        'fallback: the single direct-execution subtask must be visible');
      assert.match(finalText, /phase:\s*done/i, 'fallback: final phase must be done');
      assert.match(finalText, /stop-reason:\s*completed/i, 'fallback: fallback task must complete');
      assert.ok(finalText.includes(FALLBACK_CODE), 'fallback: the fallback final solution must enter global memory');
      assert.equal(occurrences(finalText, 'global-memory'), 1,
        'fallback: exactly one global-memory block is expected');
      assert.ok(!/\[(?!fallback-1\])[a-z0-9-]+\]/i.test(finalText.replace(/\[fallback-1\]/g, '')),
        'fallback: no invented plan step may survive a malformed planner reply');

      await assertNativeReplay(ctx, assert, agent, events, {
        prompt: TASK_PROMPT,
        expectedRequests: requests.length,
        expectedToolCalls: 0,
        toolName: 'bash',
      }, 'fallback');
    },
  });
}

async function budgetCase(ctx, assert, runTask) {
  const overBudgetPlan = {
    steps: Array.from({ length: 40 }, (_, index) => ({
      id: `budget-${index}`,
      title: `Budget step ${index}`,
    })),
  };
  const responses = [
    JSON.stringify(overBudgetPlan),
    `${BUDGET_CODE} = bounded_execute(adata)`,
    `${BUDGET_CODE} = bounded_execute(adata) # retry-safe probe`,
    'BUDGET_DONE',
  ];
  const captured = {};

  await runTask({
    prompt: TASK_PROMPT,
    responses,
    before: async (agent) => {
      captured.agent = agent;
      captured.preText = await assertPluginSection(ctx, assert, agent, 'integration/budget before turn');
      assert.match(captured.preText, /planner pending/i, 'budget: plan must be pending before the turn');
    },
    after: async (agent, { requests, events }) => {
      assert.equal(overBudgetPlan.steps.length, 40, 'budget fixture: the plan must actually exceed the declared 32-step budget');
      assert.ok(Array.isArray(requests) && requests.length >= 3 && requests.length <= 4,
        `budget: an over-budget plan must stay bounded to 3-4 model requests, got ${requests.length}`);
      const texts = requests.map((request) => requestText(request));
      const finalText = await assertPluginSection(ctx, assert, agent, 'integration/budget after turn');
      assert.match(finalText, /plan-source:\s*fallback/i, 'budget: an over-budget plan must fall back');
      assert.match(finalText, /\[fallback-1\]\s*Execute the task directly/i,
        'budget: the bounded fallback step must be the executed plan');
      assert.ok(!finalText.includes('[budget-0]'), 'budget: no over-budget plan step may survive');
      assert.ok(!finalText.includes('[budget-39]'), 'budget: the last over-budget step must not be scheduled');
      assert.match(finalText, /phase:\s*done/i, 'budget: final phase must be done');
      assert.ok(finalText.includes(BUDGET_CODE), 'budget: the bounded final solution must enter global memory');

      await assertNativeReplay(ctx, assert, agent, events, {
        prompt: TASK_PROMPT,
        expectedRequests: requests.length,
        expectedToolCalls: 0,
        toolName: 'bash',
      }, 'budget');
    },
  });
}

async function repeatedCase(ctx, assert, runTask) {
  const responses = [
    JSON.stringify({ steps: [{ id: 'probe', title: 'Probe repeated tool calls' }] }),
    { tool: 'bash', arguments: { command: REPEAT_COMMAND, description: 'Repeated-call probe' } },
    { tool: 'bash', arguments: { command: REPEAT_COMMAND, description: 'Repeated-call probe' } },
    { tool: 'bash', arguments: { command: REPEAT_COMMAND, description: 'Repeated-call probe' } },
    { tool: 'bash', arguments: { command: REPEAT_COMMAND, description: 'Repeated-call probe' } },
    'REPEAT_STOP_ACK',
  ];
  const captured = {};

  await runTask({
    prompt: TASK_PROMPT,
    responses,
    before: async (agent) => {
      captured.agent = agent;
      captured.definitions = await ctx.tools.definitions(agent);
      assert.ok(Array.isArray(captured.definitions) && captured.definitions.length > 0,
        'repeated: tools.definitions must return real model-visible tools');
      const bash = captured.definitions.find((definition) => definition.name === 'bash');
      assert.ok(bash, 'repeated: the real bash tool must be model-visible');
      const required = bash.parameters && Array.isArray(bash.parameters.required) ? bash.parameters.required : [];
      assert.ok(required.includes('command'), 'repeated: bash schema must require command');
      assert.ok(required.includes('description'), 'repeated: bash schema must require description');
      captured.preText = await assertPluginSection(ctx, assert, agent, 'integration/repeated before turn');
      assert.match(captured.preText, /planner pending/i, 'repeated: plan must be pending before the turn');
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 4 && requests.length <= 6,
        `repeated: expected 4-6 real model requests, got ${requests.length}`);
      const texts = requests.map((request) => requestText(request));
      assert.ok(texts[0].includes(TASK_PROMPT), 'repeated: first request must carry the task');
      assert.ok(texts.some((text) => text.includes('Probe repeated tool calls')),
        'repeated: the single planned subtask must be requested');

      const finalText = await assertPluginSection(ctx, assert, agent, 'integration/repeated after turn');
      assert.match(finalText, /phase:\s*done/i, 'repeated: the turn must terminate');
      assert.match(finalText, /stop-reason:\s*repeated-calls/i,
        'repeated: terminating stop reason must be repeated-calls');
      assert.match(finalText, /status:\s*terminal\s*\(done\)/i, 'repeated: final status must be terminal');
      const inspection = inspectNativeEvents(events, {
        prompt: TASK_PROMPT,
        expectedRequests: requests.length,
        expectedToolCalls: 3,
        toolName: 'bash',
      });
      assert.equal(inspection.calls, 3,
        `repeated: exactly three identical tool calls must execute before termination, got ${inspection.calls}`);
      assert.equal(inspection.results, 3,
        `repeated: each of the three real tool calls must produce a result, got ${inspection.results}`);

      await assertNativeReplay(ctx, assert, agent, events, {
        prompt: TASK_PROMPT,
        expectedRequests: requests.length,
        expectedToolCalls: 3,
        toolName: 'bash',
      }, 'repeated');
    },
  });
}

export async function integrationCheck(ctx, assert, { runTask }) {
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask driver');
  const failures = [];

  for (const [label, run] of [
    ['happy', happyCase],
    ['fallback', fallbackCase],
    ['budget', budgetCase],
    ['repeated', repeatedCase],
  ]) {
    try {
      await run(ctx, assert, runTask);
    } catch (error) {
      failures.push(`${label}: ${error && (error.stack || error.message) ? (error.stack || error.message) : error}`);
    }
  }

  assert.equal(
    failures.length,
    0,
    `integration acceptance failed in ${failures.length}/4 independent real-Agent cases:\n\n${failures.join('\n\n')}`,
  );
}