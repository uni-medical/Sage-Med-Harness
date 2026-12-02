// Independent acceptance checks for entry dsh-plugin:user/added/fbb03de26b306625dde24c0b.
// Only real host services and real DSH Agent turns are used: no source imports, no mocked
// plugin context, no inventory scanning, and no fixed entry version/hash.

const SERVICE_NAME = 'triagePipelineOrchestratorService';
const CONTEXT_NAME = 'triagePipelineOrchestratorState';
const NO_RUN_TEXT = 'No triage pipeline run yet.';

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n');
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.map((message) => textFromContent(message && message.content)).join('\n');
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let cursor = 0;
  while ((cursor = haystack.indexOf(needle, cursor)) !== -1) {
    count += 1;
    cursor += needle.length;
  }
  return count;
}

function runtimeContextEvents(events) {
  return events.filter(
    (event) =>
      event &&
      event.type === 'user/message' &&
      event.data &&
      event.data.source &&
      event.data.source.kind === 'runtime-context'
  );
}

function eventText(event) {
  return textFromContent(event && event.data && event.data.content);
}

function makeInput(initial, options) {
  return {
    doc: 'Emergency department note: 58-year-old man with sudden chest pain, diaphoresis, and normal oxygen saturation.',
    query: 'Assign the Emergency Severity Index level and justify it.',
    roles: ['A1', 'A2', 'A3'],
    initial: initial.map((item) => ({ ...item })),
    ...(options === undefined ? {} : { options })
  };
}

function classification(agentId, level, confidence) {
  return { agentId, level, confidence, reason: 'initial independent review' };
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', 'this entry is declared with the orchestration role');
  assert.equal(typeof entryId, 'string');
  assert.ok(entryId.length > 0, 'entryId must be a non-empty identifier');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'the real host must expose ' + SERVICE_NAME);
  assert.equal(typeof service.run, 'function', 'the orchestration service must expose run()');
  assert.equal(typeof service.status, 'function', 'the orchestration service must expose status()');

  const assembleContext = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    const contexts = Array.isArray(assembled && assembled.contexts) ? assembled.contexts : [];
    const found = contexts.find((item) => item && item.name === CONTEXT_NAME);
    assert.ok(found, 'host system prompt assembly must contain ' + CONTEXT_NAME);
    const text = typeof found.text === 'function' ? found.text() : found.text;
    assert.equal(typeof text, 'string');
    return text;
  };

  assert.equal(await assembleContext(), NO_RUN_TEXT);
  assert.equal(service.status().runs, 0, 'a fresh profile must not report prior pipeline runs');

  // 1. Unanimous high-confidence answer stops after the first discussion round, and the
  //    per-agent update record shows adoption versus keeping a position.
  const unanimous = [
    classification('A1', 2, 0.9),
    classification('A2', 2, 0.86),
    classification('A3', 2, 0.88)
  ];
  const run1 = service.run(makeInput(unanimous));
  assert.equal(run1.history.length, 1);
  assert.equal(run1.stop.stop, true);
  assert.equal(run1.stop.reason, 'unanimous-high-confidence');
  assert.equal(run1.stop.rounds, 1);
  assert.equal(run1.consensus.finalLevel, 2);
  assert.equal(run1.consensus.support, 3);
  assert.equal(run1.consensus.total, 3);
  assert.equal(run1.consensus.unanimous, true);
  assert.ok(Math.abs(run1.consensus.meanConfidence - 0.9) < 1e-9);

  // Paper stage 1: every agent receives the document and query in a fixed allocation order.
  assert.equal(run1.assignments.length, 3);
  assert.deepEqual(run1.assignments.map((item) => item.agentId), ['A1', 'A2', 'A3']);
  assert.deepEqual(run1.assignments.map((item) => item.order), [0, 1, 2]);
  for (const assignment of run1.assignments) {
    assert.equal(assignment.doc, makeInput(unanimous).doc);
    assert.equal(assignment.query, makeInput(unanimous).query);
  }

  // Paper stages 2-3: coarse bucket, fine candidates, and the summarizer report.
  assert.equal(run1.grouped.coarse.level, 2);
  assert.equal(run1.grouped.fine.level, 2);
  assert.equal(run1.grouped.direct.level, 2);
  assert.equal(run1.grouped.bucket, 'high');
  assert.deepEqual(run1.grouped.allowedForFine, [1, 2, 3]);
  assert.equal(run1.grouped.fineConsistent, true);
  assert.equal(run1.report.majorityLevel, 2);
  assert.equal(run1.report.confidenceScore, 0.88);
  assert.equal(run1.report.consolidatedAnalysis, 'majority=2 (3/3)');
  assert.deepEqual(run1.report.keyInformation, ['A1:2@0.90', 'A2:2@0.86', 'A3:2@0.88']);

  const round1 = run1.history[0];
  const r1a1 = round1.states.find((item) => item.agentId === 'A1');
  const r1a2 = round1.states.find((item) => item.agentId === 'A2');
  const r1a3 = round1.states.find((item) => item.agentId === 'A3');
  assert.equal(r1a1.changed, false);
  assert.equal(r1a1.reason, 'kept: no higher-confidence peer');
  assert.equal(r1a2.changed, true);
  assert.equal(r1a2.level, 2);
  assert.match(r1a2.reason, /^adopted A1 /);
  assert.equal(r1a3.changed, true);
  assert.equal(r1a3.level, 2);
  assert.match(r1a3.reason, /^adopted A1 /);
  assert.equal(round1.unanimous, true);
  assert.equal(round1.allHighConfidence, true);

  assert.equal(
    await assembleContext(),
    'Triage pipeline: rounds=1, stop=unanimous-high-confidence, finalLevel=2, support=3/3'
  );
  assert.equal(service.status().runs, 1);
  assert.equal(service.status().lastStop.reason, 'unanimous-high-confidence');
  assert.equal(service.status().lastConsensus.finalLevel, 2);

  // 2. The early-stop threshold is a real control input: the same stable, unanimous answers
  //    stop at max-rounds when below the confidence threshold and immediately when above it.
  const flat = [classification('A1', 4, 0.5), classification('A2', 4, 0.5), classification('A3', 4, 0.5)];
  const run2 = service.run(makeInput(flat, { highConfidence: 0.8, maxRounds: 2 }));
  assert.equal(run2.history.length, 2);
  assert.equal(run2.stop.stop, true);
  assert.equal(run2.stop.reason, 'max-rounds');
  assert.equal(run2.stop.rounds, 2);
  assert.equal(run2.consensus.finalLevel, 4);
  assert.equal(run2.consensus.support, 3);
  assert.equal(run2.report.confidenceScore, 0.5);

  const run2b = service.run(makeInput(flat, { highConfidence: 0.4, maxRounds: 2 }));
  assert.equal(run2b.history.length, 1);
  assert.equal(run2b.stop.reason, 'unanimous-high-confidence');
  assert.equal(service.status().runs, 3);

  // 3. Coarse-to-fine allocation: a high bucket only refines 1..3, a fine answer outside the
  //    candidate set is recorded as inconsistent, and repeated stable answers trigger exit.
  const split = [classification('A1', 1, 0.8), classification('A2', 5, 0.8), classification('A3', 1, 0.8)];
  const run3 = service.run(makeInput(split, { highConfidence: 0.8, maxRounds: 5 }));
  assert.equal(run3.grouped.bucket, 'high');
  assert.deepEqual(run3.grouped.allowedForFine, [1, 2, 3]);
  assert.equal(run3.grouped.fineConsistent, false);
  assert.equal(run3.report.majorityLevel, 1);
  assert.equal(run3.report.majorityCount, 2);
  assert.equal(run3.stop.reason, 'all-agents-exited');
  assert.equal(run3.history.length, 2);
  assert.deepEqual([...run3.stop.exitedAgents].sort(), ['A1', 'A2', 'A3']);
  assert.equal(run3.consensus.finalLevel, 1);
  assert.equal(run3.consensus.support, 2);
  assert.equal(run3.consensus.unanimous, false);

  const boundary = [classification('A1', 3, 0.9), classification('A2', 5, 0.9), classification('A3', 1, 0.9)];
  const run3b = service.run(makeInput(boundary, { highConfidence: 0.8, maxRounds: 1 }));
  assert.equal(run3b.grouped.bucket, 'boundary');
  assert.deepEqual(run3b.grouped.allowedForFine, [1, 2, 3, 4, 5]);
  assert.equal(run3b.grouped.fineConsistent, true);
  assert.equal(run3b.stop.reason, 'max-rounds');
  assert.equal(run3b.consensus.finalLevel, 1);
  assert.equal(run3b.consensus.support, 1);
  assert.equal(service.status().runs, 5);

  // 4. Discussion updates only when a peer has higher confidence; otherwise the agent keeps
  //    and defends its own answer. A stable but low-confidence split runs to the round limit.
  const adopt = [classification('A1', 3, 0.6), classification('A2', 2, 0.9), classification('A3', 2, 0.85)];
  const run4 = service.run(makeInput(adopt, { highConfidence: 0.8, maxRounds: 5 }));
  assert.equal(run4.stop.reason, 'unanimous-high-confidence');
  assert.equal(run4.history.length, 1);
  assert.equal(run4.consensus.finalLevel, 2);
  assert.equal(run4.consensus.support, 3);
  const r4a1 = run4.history[0].states.find((item) => item.agentId === 'A1');
  const r4a2 = run4.history[0].states.find((item) => item.agentId === 'A2');
  assert.equal(r4a1.changed, true);
  assert.equal(r4a1.level, 2);
  assert.match(r4a1.reason, /^adopted A2 /);
  assert.equal(r4a2.changed, false);
  assert.equal(r4a2.reason, 'kept: no higher-confidence peer');

  const lowSplit = [classification('A1', 3, 0.6), classification('A2', 2, 0.7), classification('A3', 4, 0.7)];
  const run4b = service.run(makeInput(lowSplit, { highConfidence: 0.8, maxRounds: 2 }));
  assert.equal(run4b.history.length, 2);
  assert.equal(run4b.stop.reason, 'max-rounds');
  assert.equal(run4b.consensus.finalLevel, 2);
  assert.equal(run4b.consensus.support, 2);
  assert.equal(run4b.consensus.total, 3);
  assert.equal(run4b.consensus.unanimous, false);
  assert.equal(run4b.report.confidenceScore, 0.6667);
  assert.equal(service.status().runs, 7);

  // 5. Invalid documents, role sets, levels, and confidences are rejected at the real service
  //    boundary instead of silently producing a consensus.
  assert.throws(() => service.run({ ...makeInput(unanimous), doc: '   ' }), /doc must be a non-empty string/);
  assert.throws(() => service.run({ ...makeInput(unanimous), roles: [] }), /roles must be a non-empty array/);
  assert.throws(
    () => service.run(makeInput([classification('A1', 6, 0.5), classification('A2', 2, 0.5), classification('A3', 2, 0.5)])),
    /level must be an integer in 1\.\.5/
  );
  assert.throws(
    () => service.run(makeInput([classification('A1', 2, 1.2), classification('A2', 2, 0.5), classification('A3', 2, 0.5)])),
    /confidence must be a number in \[0,1\]/
  );
  assert.equal(service.status().runs, 7, 'rejected runs must not advance the run counter');

  assert.equal(
    await assembleContext(),
    'Triage pipeline: rounds=2, stop=max-rounds, finalLevel=2, support=2/3'
  );
  assert.notEqual(await assembleContext(), NO_RUN_TEXT);
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', 'this entry is declared with the orchestration role');
  assert.equal(typeof entryId, 'string');
  assert.ok(entryId.length > 0);
  assert.equal(typeof runTask, 'function', 'the host must provide the real integration task runner');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'the real host must expose ' + SERVICE_NAME);
  assert.equal(typeof service.run, 'function');
  assert.equal(typeof service.status, 'function');
  assert.equal(service.status().runs, 0);

  const unanimous = [
    classification('A1', 2, 0.9),
    classification('A2', 2, 0.86),
    classification('A3', 2, 0.88)
  ];

  // Phase 1: before any run, the fresh Agent request and runtime-context event show the
  // no-run snapshot exactly once. This proves the context is model-visible, not just stored.
  const first = await runTask({
    prompt: 'Inspect the current triage pipeline state before doing anything else.',
    responses: ['I will inspect the current pipeline state.']
  });
  assert.ok(first.requests.length >= 1, 'first integration task made no model request');
  const firstText = requestText(first.requests[0]);
  assert.equal(countOccurrences(firstText, NO_RUN_TEXT), 1, 'fresh model request must contain the no-run state exactly once');
  const firstContextEvents = runtimeContextEvents(first.events);
  assert.equal(firstContextEvents.length, 1, 'one fresh Agent step must have one runtime-context snapshot');
  assert.equal(eventText(firstContextEvents[0]).includes(NO_RUN_TEXT), true);
  assert.equal(service.status().runs, 0);

  // Phase 2: a real service run before the Agent turn changes the model-visible context.
  await runTask({
    prompt: 'Use the current triage pipeline result in your answer.',
    responses: ['The pipeline result is available.'],
    before() {
      const result = service.run(makeInput(unanimous));
      assert.equal(result.stop.reason, 'unanimous-high-confidence');
    },
    after(agent, { requests, events }) {
      const expected =
        'Triage pipeline: rounds=1, stop=unanimous-high-confidence, finalLevel=2, support=3/3';
      assert.equal(service.status().runs, 1);
      assert.equal(service.status().lastStop.reason, 'unanimous-high-confidence');
      assert.equal(service.status().lastConsensus.finalLevel, 2);
      const text = requestText(requests[0]);
      assert.equal(countOccurrences(text, expected), 1, 'model request must contain the run state exactly once');
      assert.equal(countOccurrences(text, NO_RUN_TEXT), 0, 'model request must not retain the stale no-run state');
      const contextEvents = runtimeContextEvents(events);
      assert.equal(contextEvents.length, 1);
      assert.equal(countOccurrences(eventText(contextEvents[0]), expected), 1);
    }
  });

  // Phase 3: a different threshold/round limit produces a different early-stop decision and
  // a different prompt state, so the control values actually drive observable host behavior.
  await runTask({
    prompt: 'Explain why the pipeline stopped.',
    responses: ['It stopped at the configured round limit.'],
    before() {
      const flat = [classification('A1', 4, 0.5), classification('A2', 4, 0.5), classification('A3', 4, 0.5)];
      const result = service.run(makeInput(flat, { highConfidence: 0.8, maxRounds: 2 }));
      assert.equal(result.stop.reason, 'max-rounds');
      assert.equal(result.history.length, 2);
    },
    after(agent, { requests, events }) {
      const expected = 'Triage pipeline: rounds=2, stop=max-rounds, finalLevel=4, support=3/3';
      assert.equal(service.status().runs, 2);
      assert.equal(service.status().lastStop.reason, 'max-rounds');
      const text = requestText(requests[0]);
      assert.equal(countOccurrences(text, expected), 1);
      const contextEvents = runtimeContextEvents(events);
      assert.equal(contextEvents.length, 1);
      assert.equal(countOccurrences(eventText(contextEvents[0]), expected), 1);
    }
  });

  // Phase 4: the paper's rounds, early stop, and consensus must be executed by the real DSH
  // Agent loop, not only by a service a person calls by hand. A model-visible orchestration
  // tool is the minimum driving entry: the model calls it, the host executes it, and the
  // resulting decision returns to the next model request.
  const tools = Array.isArray(first.requests[0].tools) ? first.requests[0].tools : [];
  const triageTool = tools.find(
    (tool) =>
      tool &&
      typeof tool.name === 'string' &&
      /triage/i.test(tool.name + ' ' + String(tool.description === undefined ? '' : tool.description))
  );
  assert.ok(
    triageTool,
    'orchestration control flow is not executed by DSH: the model-visible tool list has no triage orchestration tool, so the pipeline only runs when a person or another service calls ' +
      SERVICE_NAME +
      '.run(); expose the paper pipeline as a real tool whose result drives the next model request'
  );

  const runsBeforeTool = service.status().runs;
  await runTask({
    prompt: 'Use the triage orchestration tool on the patient note, then report the final ESI level.',
    responses: [
      { tool: triageTool.name, arguments: makeInput(unanimous) },
      'The orchestration tool returned the final ESI level.'
    ],
    after(agent, { requests, events }) {
      const toolResults = events.filter((event) => event && event.type === 'tool/result');
      assert.equal(toolResults.length, 1, 'the real Agent turn must execute exactly one triage tool call');
      const message = toolResults[0].data && toolResults[0].data.message;
      assert.ok(message, 'tool/result event must carry a message');
      assert.notEqual(message.isError, true, 'triage orchestration tool must not return an execution error');
      const resultText = textFromContent(message.content);
      assert.ok(resultText.length > 0, 'triage tool result must be visible to the model');
      assert.match(
        resultText,
        /final|consensus|esi|level|stop|round/i,
        'triage tool result must expose the pipeline decision, not just an acknowledgement'
      );
      assert.match(resultText, /\b2\b/, 'triage tool result must expose the final ESI level');

      assert.ok(requests.length >= 2, 'the tool call must produce a follow-up model request');
      const toolMessages = (requests[1].messages || []).filter((item) => item && item.role === 'tool');
      assert.equal(toolMessages.length, 1, 'the tool result must be part of the next model request');
      assert.equal(textFromContent(toolMessages[0].content), resultText);

      assert.ok(
        service.status().runs > runsBeforeTool,
        'the model-visible tool must execute the same pipeline engine and update the shared state'
      );
      assert.equal(service.status().lastConsensus.finalLevel, 2);
    }
  });
}