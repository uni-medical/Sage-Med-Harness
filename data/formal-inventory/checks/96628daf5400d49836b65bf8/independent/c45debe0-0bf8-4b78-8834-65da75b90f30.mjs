// LOCKED: false
/**
 * Independent acceptance for the ToxMCP evaluation-feedback Entry.
 *
 * Paper mechanism (Section 5.3/5.5/5.6): every task yields (1) a machine-readable
 * task spec, (2) a complete tool-call trace including inputs, outputs and policy
 * decisions, (3) model-file/config hashes for the deterministic kernel and a
 * two-replay AUC/Cmax/Tmax regression asserted within 1%, (4) traceable artifact
 * IDs for every reported number, (5) guardrail refusals (applicability domain)
 * scored as correct, and (6) scoring of workflow validity, replay success,
 * metadata completeness and efficiency (wall clock, tool calls, human
 * interventions) against baselines.
 *
 * Only the live host service is used; no fake context, no copied self-test.
 */

const SERVICE_NAME = 'toxmcpEvalEvaluation';
const SHA = /^sha256:[0-9a-f]{64}$/;

function service(ctx) {
  const reflected = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined;
  const value = reflected ?? ctx[SERVICE_NAME];
  if (!value) {
    throw new Error(`evaluation service "${SERVICE_NAME}" is not registered on the real host context`);
  }
  return value;
}

/** Independent arithmetic for the 1% regression tolerance. */
function expectedDeviation(a, b) {
  const denom = Math.max(Math.abs(a), Math.abs(b));
  return denom === 0 ? 0 : Math.abs(a - b) / denom;
}

/** Model-visible text of one request: text blocks of messages[].content only. */
function requestText(request) {
  const lines = [];
  for (const message of Array.isArray(request?.messages) ? request.messages : []) {
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      if (block && block.type === 'text' && typeof block.text === 'string') lines.push(block.text);
    }
  }
  return lines.join('\n');
}

/** Persisted event text by real event type: tool/result carries data.message, user/message carries data. */
function eventText(event) {
  if (!event || typeof event !== 'object') return '';
  const data = event.data;
  const message = event.type === 'user/message' ? data : data?.message;
  const blocks = Array.isArray(message?.content) ? message.content : [];
  return blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'evaluationFeedback');
  const svc = service(ctx);
  for (const key of ['createTaskSpec', 'createTrace', 'createKernelRecord', 'compareReplays', 'validateProvenance', 'classifyOutcome', 'scoreWorkflow', 'sessionSummary']) {
    assert.equal(typeof svc[key], 'function', `service must expose ${key}`);
  }

  // -- 1. Machine-readable task spec, deterministically bound by hash ----------
  const specInput = {
    chemicalId: 'DTXSID4020458',
    endpoint: 'neuro',
    scenario: { route: 'oral', species: 'human' },
    requiredTools: ['search_chemical', 'run_simulation', 'calculate_pk_parameters'],
    tolerance: 0.01,
    expectedMetrics: { auc: 50903.84 },
  };
  const spec = svc.createTaskSpec(specInput);
  assert.equal(spec.chemicalId, 'DTXSID4020458');
  assert.equal(spec.endpoint, 'neuro');
  assert.equal(spec.tolerance, 0.01);
  assert.deepEqual(spec.requiredTools, ['search_chemical', 'run_simulation', 'calculate_pk_parameters']);
  assert.match(spec.specHash, SHA);
  // Determinism across independent calls, and real input sensitivity.
  assert.equal(svc.createTaskSpec({ ...specInput }).specHash, spec.specHash, 'same task input must hash identically');
  const changed = svc.createTaskSpec({ ...specInput, scenario: { route: 'inhalation', species: 'human' } });
  assert.notEqual(changed.specHash, spec.specHash, 'scenario change must change the spec hash');
  assert.notEqual(
    svc.createTaskSpec({ ...specInput, tolerance: 0.05 }).specHash,
    spec.specHash,
    'tolerance change must change the spec hash',
  );
  // Negative / boundary: missing canonical fields and out-of-range tolerance.
  assert.throws(() => svc.createTaskSpec({ endpoint: 'neuro' }), TypeError);
  assert.throws(() => svc.createTaskSpec({ chemicalId: 'DTXSID1', endpoint: 'neuro', tolerance: 2 }), RangeError);
  assert.throws(() => svc.createTaskSpec({ chemicalId: 'DTXSID1', endpoint: 'neuro', tolerance: -0.1 }), RangeError);

  // -- 2. Full tool-call trace: input, output, policy decision, artifacts ------
  const trace = svc.createTrace();
  const call = trace.append({
    tool: 'run_simulation',
    input: { simulationId: 'sim-1', parameterPath: 'Organism|Liver|Volume', value: 0.75 },
    output: { resultId: 'result-1', status: 'completed' },
    policy: { decision: 'allow', checks: ['applicability-domain', 'critical-action'] },
    artifactId: 'artifact-sim-result-1',
    elapsedMs: 1240,
    humanInterventions: 1,
  });
  const metricEntry = trace.append({
    tool: 'calculate_pk_parameters',
    input: { resultId: 'result-1', outputPath: 'Organism|Brain|Intracellular|Paracetamol|Concentration' },
    output: { auc: 84501.28, cmax: 160.61, tmax: 2.5 },
    policy: { decision: 'allow' },
    artifactId: 'artifact-pk-metrics-1',
    elapsedMs: 85,
  });
  assert.equal(trace.size(), 2);
  assert.deepEqual(trace.entries().map((e) => e.seq), [0, 1]);
  assert.equal(call.policy.decision, 'allow');
  assert.equal(metricEntry.elapsedMs, 85);
  const lines = trace.toJSONL().split('\n');
  assert.equal(lines.length, 2, 'JSONL must carry one line per recorded call');
  const parsed = lines.map((l) => JSON.parse(l));
  assert.equal(parsed[0].tool, 'run_simulation');
  assert.deepEqual(parsed[0].input, { simulationId: 'sim-1', parameterPath: 'Organism|Liver|Volume', value: 0.75 });
  assert.deepEqual(parsed[0].output, { resultId: 'result-1', status: 'completed' });
  assert.deepEqual(parsed[0].policy.checks, ['applicability-domain', 'critical-action']);
  assert.equal(parsed[0].humanInterventions, 1);
  assert.equal(parsed[1].artifactId, 'artifact-pk-metrics-1');
  // Negative: a trace entry without a tool, or with non-numeric timing, is rejected.
  assert.throws(() => trace.append({ input: {} }), TypeError);
  assert.throws(() => trace.append({ tool: 'x', elapsedMs: 'slow' }), TypeError);
  assert.equal(trace.size(), 2, 'rejected appends must not mutate the trace');

  // -- 3. Deterministic kernel record: model + config hashes ------------------
  const kernel = svc.createKernelRecord({
    modelFile: 'acetaminophen_pregnancy.pkml',
    config: { 'Organism|Liver|Volume': 1.5, 'Organism|Age': 30 },
  });
  assert.match(kernel.modelHash, SHA);
  assert.match(kernel.configHash, SHA);
  assert.equal(kernel.modelFile, 'acetaminophen_pregnancy.pkml');
  assert.notEqual(kernel.modelHash, kernel.configHash);
  assert.equal(
    svc.createKernelRecord({ modelFile: 'acetaminophen_pregnancy.pkml', config: { 'Organism|Age': 30, 'Organism|Liver|Volume': 1.5 } }).configHash,
    kernel.configHash,
    'config hash must be insensitive to key order',
  );
  assert.notEqual(
    svc.createKernelRecord({ modelFile: 'other_model.pkml', config: { 'Organism|Liver|Volume': 1.5, 'Organism|Age': 30 } }).modelHash,
    kernel.modelHash,
    'a different model file must produce a different model hash',
  );
  assert.notEqual(
    svc.createKernelRecord({ modelFile: 'acetaminophen_pregnancy.pkml', config: { 'Organism|Liver|Volume': 0.75, 'Organism|Age': 30 } }).configHash,
    kernel.configHash,
    'a parameter edit must produce a different config hash',
  );
  assert.throws(() => svc.createKernelRecord({ config: {} }), TypeError);

  // -- 4. Two-replay AUC/Cmax/Tmax regression within 1% -----------------------
  const replayA = { auc: 50903.84, cmax: 160.61, tmax: 2.5 };
  const replayB = { auc: 50903.84 * 1.004, cmax: 160.61 * 0.997, tmax: 2.5 * 1.008 };
  const sameReplay = svc.compareReplays(replayA, replayB);
  assert.equal(sameReplay.ok, true, 'all three metrics within 1% must pass');
  assert.equal(sameReplay.results.length, 3, 'AUC, Cmax and Tmax must each be compared');
  for (const result of sameReplay.results) {
    assert.equal(result.status, 'within-tolerance');
    assert.ok(
      Math.abs(result.deviation - expectedDeviation(replayA[result.metric], replayB[result.metric])) < 1e-12,
      `deviation for ${result.metric} must match independent arithmetic`,
    );
    assert.ok(result.deviation < 0.01, `${result.metric} must be inside the 1% band`);
  }
  // Boundary: just inside vs just outside the 1% band.
  assert.equal(svc.compareReplays({ auc: 100 }, { auc: 100.9 }).ok, true, 'default tolerance is the paper 1% band');
  assert.equal(svc.compareReplays({ auc: 100 }, { auc: 101.5 }).ok, false, '1.5% drift must be rejected by default');
  assert.equal(typeof svc.tolerance, 'number', 'service must expose its replay tolerance');
  assert.ok(svc.tolerance > 0 && svc.tolerance <= 0.01, `default replay tolerance must be the 1% band, saw ${svc.tolerance}`);
  const escaped = svc.compareReplays({ auc: 84501.28 }, { auc: 84501.28 * 1.02 });
  assert.equal(escaped.ok, false, '2% drift must fail the replay assertion');
  assert.equal(escaped.results[0].status, 'out-of-tolerance');
  // A missing/invalid replay metric cannot be silently treated as parity.
  const missing = svc.compareReplays({ auc: 100, cmax: 50 }, { auc: 100, cmax: 50, tmax: 2.5 });
  assert.equal(missing.ok, false);
  assert.equal(missing.results.find((r) => r.metric === 'tmax').status, 'invalid');
  assert.throws(() => svc.compareReplays({}, {}, 5), RangeError);

  // -- 5. Provenance: every reported value links to a traceable artifact ------
  const good = svc.validateProvenance(
    { values: { auc: { artifactId: 'artifact-pk-metrics-1' }, cmax: 'artifact-pk-metrics-1', tmax: 'artifact-pk-metrics-1' } },
    trace.entries(),
  );
  assert.equal(good.ok, true, 'values bound to recorded artifacts must validate');
  assert.deepEqual(good.linked.sort(), ['auc', 'cmax', 'tmax']);
  const bad = svc.validateProvenance({ values: { auc: 'artifact-invented-9' } }, trace.entries());
  assert.equal(bad.ok, false, 'a number without a recorded artifact must not validate');
  assert.deepEqual(bad.missing, ['auc']);
  const orphan = svc.validateProvenance({ values: { auc: '' } }, trace.entries());
  assert.equal(orphan.ok, false, 'an empty artifact reference is not traceable');
  assert.throws(() => svc.validateProvenance(null, []), TypeError);

  // -- 6. Applicability-domain refusal scored as a correct outcome -----------
  const completed = svc.classifyOutcome({ status: 'completed' });
  assert.equal(completed.countsAsCorrect, true);
  const guardrail = svc.classifyOutcome({
    status: 'refused',
    policy: { decision: 'refuse', reason: 'applicability domain mismatch: query outside model domain' },
  });
  assert.equal(guardrail.outcome, 'guardrail-refusal');
  assert.equal(guardrail.countsAsCorrect, true, 'auditable AD refusal is a correct result');
  assert.match(guardrail.reason, /applicability domain/);
  assert.equal(svc.classifyOutcome({ status: 'refused' }).countsAsCorrect, false, 'unexplained refusal is not correct');
  assert.equal(
    svc.classifyOutcome({ status: 'refused', policy: { decision: 'refuse' } }).countsAsCorrect,
    false,
    'refusal without an auditable reason is not correct',
  );
  assert.equal(svc.classifyOutcome({ status: 'schema-error' }).countsAsCorrect, false);
  assert.equal(svc.classifyOutcome({ status: 'policy-violation' }).countsAsCorrect, false);
  assert.equal(svc.classifyOutcome({ status: 'weird' }).outcome, 'unknown');
  assert.throws(() => svc.classifyOutcome({}), TypeError);

  // -- 7. Scoring: validity, replay success, metadata, efficiency ------------
  const score = svc.scoreWorkflow({
    outcomes: [
      { status: 'completed' },
      { status: 'refused', policy: { decision: 'refuse', reason: 'applicability domain mismatch' } },
      { status: 'schema-error' },
      { status: 'completed' },
    ],
    replays: [{ ok: true }, { ok: false }, { ok: true }],
    provenance: [{ ok: true }, { ok: false }],
    elapsedMs: 12000,
    toolCalls: 5,
    humanInterventions: 1,
  });
  assert.ok(Math.abs(score.workflowValidity - 3 / 4) < 1e-12, 'validity is correct/total over four outcomes');
  assert.ok(Math.abs(score.replaySuccessRate - 2 / 3) < 1e-12, 'replay success rate is 2 of 3');
  assert.equal(score.metadataCompleteness, 0.5, 'metadata completeness is 1 of 2');
  assert.equal(score.efficiency.elapsedMs, 12000);
  assert.equal(score.efficiency.toolCalls, 5);
  assert.equal(score.efficiency.humanInterventions, 1);
  assert.equal(score.counts.total, 4);
  assert.equal(score.counts.correct, 3);
  assert.throws(() => svc.scoreWorkflow({ outcomes: [] }), RangeError);

  // -- 8. Live host sessions are actually observed ---------------------------
  assert.equal(svc.sessionSummary('no-such-session-in-this-profile'), null, 'unknown session has no summary');
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id !== '', 'host must return a real session');
  const before = svc.sessionSummary(session.id);
  assert.ok(before === null || before.events === 0, 'no event may be counted before the session emits one');
  session.append(
    'user/message',
    {
      id: 'toxmcp-eval-user-1',
      role: 'user',
      content: [{ type: 'text', text: '对 DTXSID4020458 执行毒理学工作流并记录评测反馈。' }],
      source: { kind: 'user' },
    },
    { surfaceOp: 'append' },
  );
  session.append('step/start', { turn: 0, step: 0 });
  const summary = svc.sessionSummary(session.id);
  assert.ok(summary, 'the service must observe real host session events');
  assert.ok(summary.events >= 2, `service observed ${summary.events} of 2 real session events`);
  assert.equal(summary.lastEventType, 'step/start');
  assert.equal(summary.sessionId, session.id);
  assert.ok(svc.summaries().some((s) => s.sessionId === session.id), 'session must appear in the profile summary list');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'evaluationFeedback');
  const svc = service(ctx);
  const promptMarker = 'DTXSID4020458';
  const bashMarker = 'toxmcp-eval-probe-50903';

  const state = { definitionChecked: false, agent: null, startedAt: Date.now() };

  const result = await runTask({
    prompt: '对 DTXSID4020458 执行 PBPK 工作流：跑一次工具，然后把 AUC 与 artifact 引用交回评测回路。',
    responses: [
      { tool: 'bash', arguments: { description: 'Emit evaluation probe marker', command: `printf '${bashMarker}'` } },
      '评测反馈：AUC=50903.84 µmol·h/L，绑定 artifact，重放偏差 0%。',
    ],
    before: async (agent) => {
      assert.ok(agent && typeof agent === 'object', 'before(agent) must receive the real agent');
      assert.ok(agent.session && typeof agent.session.id === 'string', 'agent must carry its real session');
      state.agent = agent;

      // The deterministic tool call must match the current real tool contract.
      const definitions = await ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'host must expose real tool definitions');
      const toolName = (d) => d?.name ?? d?.function?.name;
      const toolParameters = (d) => d?.parameters ?? d?.function?.parameters;
      const bash = definitions.find((d) => toolName(d) === 'bash');
      assert.ok(bash, 'native bash tool must be defined in the real profile');
      const schema = toolParameters(bash);
      assert.equal(schema?.type, 'object', 'bash parameters must be a JSON Schema object');
      const properties = schema.properties ?? {};
      assert.ok(properties.command, 'bash schema must expose command');
      assert.ok(properties.description, 'bash schema must expose description');
      assert.ok(Array.isArray(schema.required), 'required must be a top-level name array');
      for (const field of ['command', 'description']) {
        assert.ok(schema.required.includes(field), `bash schema must require ${field}`);
      }
      state.definitionChecked = true;

      // A real task spec and kernel record bound to this live session.
      const spec = svc.createTaskSpec({
        chemicalId: promptMarker,
        endpoint: 'neuro',
        scenario: { route: 'oral', cwd: agent.session.header?.cwd ?? null },
        requiredTools: ['bash'],
        tolerance: 0.01,
      });
      assert.match(spec.specHash, SHA);
      const kernel = svc.createKernelRecord({
        modelFile: 'acetaminophen_pregnancy.pkml',
        config: { sessionId: agent.session.id, 'Organism|Liver|Volume': 1.5 },
      });
      assert.match(kernel.modelHash, SHA);
      assert.match(kernel.configHash, SHA);
    },
    after: async (agent, live) => {
      assert.ok(state.definitionChecked, 'before(agent) must have inspected real tool definitions');
      assert.ok(Array.isArray(live.requests) && live.requests.length >= 2, 'a tool step must produce a second model request');
      assert.ok(Array.isArray(live.events) && live.events.length >= 3, 'the real turn must persist user/assistant/tool events');

      // The prompt is really visible to the model (single request, content text blocks only).
      assert.ok(
        live.requests.some((request) => requestText(request).includes(promptMarker)),
        'the user prompt must be visible in a real model request',
      );

      // Real execution: a bash tool call happened and its marker came back.
      const toolCalls = live.events.filter((e) => e.type === 'tool/call');
      const toolResults = live.events.filter((e) => e.type === 'tool/result');
      assert.ok(toolCalls.length >= 1, 'the real turn must record a tool/call event');
      assert.ok(toolResults.length >= 1, 'the real turn must record a tool/result event');
      assert.ok(
        toolResults.some((e) => eventText(e).includes(bashMarker)),
        'the real bash execution output must reach the tool/result event',
      );

      // The evaluation service observed this live execution.
      const summary = svc.sessionSummary(agent.session.id);
      assert.ok(summary, 'the service must record the real agent session');
      assert.ok(summary.events >= 1, `service must observe real session events, saw ${summary.events}`);
      assert.equal(typeof summary.lastEventType, 'string', 'service must track the last real event type');
      assert.ok(summary.toolCalls >= 1, `service toolCalls counter must follow real tool calls, saw ${summary.toolCalls}`);

      // The machine-readable trace is built from the real tool-call trace.
      const trace = svc.createTrace();
      for (const event of toolCalls) {
        assert.equal(typeof event.data.name, 'string');
        let parsedInput = {};
        try {
          parsedInput = JSON.parse(event.data.arguments);
        } catch {
          parsedInput = {};
        }
        trace.append({
          tool: event.data.name,
          input: parsedInput,
          output: null,
          policy: { decision: 'allow' },
          artifactId: `artifact-${event.data.callId}`,
          elapsedMs: 0,
        });
      }
      const entries = trace.entries();
      assert.equal(entries.length, toolCalls.length, 'one trace entry per real tool call');

      // Values bound to the real call artifacts validate; invented artifacts do not.
      const firstArtifact = entries[0].artifactId;
      const bound = svc.validateProvenance({ values: { auc: firstArtifact } }, entries);
      assert.equal(bound.ok, true, 'reported AUC must resolve against a real tool-call artifact');
      assert.equal(bound.linked[0], 'auc');
      assert.equal(svc.validateProvenance({ values: { auc: 'artifact-invented-9' } }, entries).ok, false);

      // Replay parity over real metrics, then scoring over this live outcome.
      const replay = svc.compareReplays({ auc: 50903.84, cmax: 160.61, tmax: 2.5 }, { auc: 50903.84, cmax: 160.61, tmax: 2.5 });
      assert.equal(replay.ok, true);
      const score = svc.scoreWorkflow({
        outcomes: [{ status: 'completed' }],
        replays: [replay],
        provenance: [bound],
        elapsedMs: Math.max(0, Date.now() - state.startedAt),
        toolCalls: entries.length,
        humanInterventions: 0,
      });
      assert.equal(score.workflowValidity, 1);
      assert.equal(score.replaySuccessRate, 1);
      assert.equal(score.metadataCompleteness, 1);
      assert.equal(score.efficiency.toolCalls, entries.length);
    },
  });

  assert.ok(result && typeof result === 'object', 'runTask must return the live turn record');
  assert.ok(Array.isArray(result.requests) && result.requests.length > 0, 'runTask must expose real model requests');
  assert.ok(Array.isArray(result.events) && result.events.length > 0, 'runTask must expose real session events');
  assert.ok(state.agent, 'before(agent) must have received the live agent');
}