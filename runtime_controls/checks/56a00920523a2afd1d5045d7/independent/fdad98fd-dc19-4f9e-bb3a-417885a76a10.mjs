// LOCKED: false
// Independent acceptance for the MedSkillAudit layered-audit orchestration extension.
// The entry is an extension service (ctx.provide) plus session-event observability; it does not
// replace AgentFactory or decide model/tool calls. runtimeCheck exercises the installed service
// through the real host context. integrationCheck drives a real deterministic Agent turn in a
// fresh Profile and verifies the observability write-back against that turn's actual tool call.
const SERVICE = 'medSkillAuditOrchestrator';
const ISO = Object.freeze([
  'functionalSuitability', 'reliability', 'usability', 'performanceEfficiency',
  'maintainability', 'portability', 'security', 'compatibility',
]);

function criteria(score) {
  return Array.from({length: 25}, (_, i) => ({id: 'c' + i, dimension: ISO[i % ISO.length], score}));
}

function structural(overrides = {}) {
  return {
    crashRate: 0,
    dependencyConflicts: [],
    skillMd: {name: 'probe-skill', description: 'probe skill', returnTypesConsistent: true},
    determinism: {unseededRandom: false, unboundedLoops: false},
    security: {unsanitizedEvalExec: false, promptInjectionVectors: false},
    ...overrides,
  };
}

function research(overrides = {}) {
  return {
    scientificIntegrity: {fabricatedCitations: false, fabricatedDois: false, fabricatedSampleSizes: false, fabricatedPValues: false},
    practiceBoundaries: {directDiagnosticConclusions: false, medicalDisclaimerPresent: true},
    methodologicalBaseline: {correlationCausationConflation: false, otherLogicalFallacies: []},
    codeUsability: {syntaxErrors: false, missingCoreDependencies: false, codeProduced: true},
    ...overrides,
  };
}

function output(l1, l2) {
  return {
    layer1: {
      functionalCorrectness: l1[0], reliability: l1[1], efficiency: l1[2], scopeAdherence: l1[3],
    },
    layer2: l2,
  };
}

const perfectOutput = () => output([10, 10, 10, 10], 60);

function skill(overrides = {}) {
  return {
    id: 'acceptance-probe',
    category: 'data-analysis',
    complexity: 'simple',
    staticCriteria: criteria(4),
    structural: structural(),
    dynamicOutputs: [perfectOutput(), perfectOutput(), perfectOutput()],
    research: research(),
    ...overrides,
  };
}

const stage = (report, name) => report.stages.find(s => s.stage === name);

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(block => (block && block.type === 'text' ? block.text : '')).join('');
}

function auditRecordsOf(pluginRecordOf, events) {
  const records = [];
  for (const event of events) {
    let record;
    try {
      record = pluginRecordOf(event);
    } catch {
      record = undefined;
    }
    if (record && /audit/i.test(record.type)) records.push(record);
  }
  return records;
}

export async function runtimeCheck(ctx, assert, {entryId, role} = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context, not a stub');
  assert.equal(role, 'orchestration', 'this entry is registered for the orchestration role');
  assert.equal(typeof ctx.reflect?.get, 'function', 'the real host context must expose ctx.reflect.get');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', 'the installed plugin must provide ' + SERVICE);
  for (const method of ['auditSkill', 'renderMarkdownReport', 'computeStaticScore', 'computeDynamicMean', 'evaluateStructuralVeto', 'evaluateResearchVeto', 'mapDisposition']) {
    assert.equal(typeof service[method], 'function', SERVICE + '.' + method + ' must be callable');
  }
  const constants = service.constants;
  assert.ok(constants && typeof constants === 'object', SERVICE + ' must publish the paper constants');
  assert.equal(constants.STATIC_WEIGHT, 0.4);
  assert.equal(constants.DYNAMIC_WEIGHT, 0.6);
  assert.equal(constants.CRASH_RATE_LIMIT, 0.2);
  assert.deepEqual(constants.DISPOSITION_THRESHOLDS, {productionReady: 85, limitedRelease: 75, betaOnly: 60});
  assert.deepEqual(constants.COMPLEXITY_INPUT_COUNTS, {simple: 3, moderate: 5, complex: 7});
  assert.equal(constants.STATIC_WEIGHT + constants.DYNAMIC_WEIGHT, 1);

  // 1) Clean double-gate pass: S_static 50, D_mean 100 -> Final = 0.4*50 + 0.6*100 = 80.
  const pass = service.auditSkill(skill({staticCriteria: criteria(2)}));
  assert.equal(pass.staticScore, 50, '25 uniform criteria at 2/4 must aggregate to S_static 50');
  assert.equal(pass.dynamicMean, 100, 'three perfect outputs must average D_mean 100');
  assert.equal(pass.finalScore, 80, 'weighted final score must be 0.4*50 + 0.6*100');
  assert.equal(pass.disposition, 'Limited Release', '80 must map to Limited Release');
  assert.equal(pass.expectedInputCount, 3, 'simple complexity must declare 3 dynamic inputs');
  for (const dimension of ISO) assert.equal(pass.staticDimensionScores[dimension], 50, 'ISO dimension ' + dimension + ' must aggregate to 50');
  assert.equal(stage(pass, 'static-audit').status, 'passed');
  assert.equal(stage(pass, 'dynamic-audit').status, 'passed');
  assert.equal(stage(pass, 'research-veto').status, 'passed');
  assert.equal(stage(pass, 'scoring').status, 'passed');
  assert.deepEqual(JSON.parse(JSON.stringify(pass)), pass, 'structured report must be losslessly JSON-serializable');
  const markdown = service.renderMarkdownReport(pass);
  for (const fragment of ['Limited Release', 'Final Score: 80', 'S_static: 50', 'D_mean: 100', 'static-audit: passed']) {
    assert.ok(markdown.includes(fragment), 'Markdown report must contain ' + fragment);
  }

  // 2) Complexity-scaled dynamic budget (paper 2.3.3): 3 / 5 / 7 inputs, mismatches must not be scored.
  assert.equal(service.auditSkill(skill({complexity: 'moderate', dynamicOutputs: Array.from({length: 5}, perfectOutput)})).expectedInputCount, 5);
  assert.equal(service.auditSkill(skill({complexity: 'complex', dynamicOutputs: Array.from({length: 7}, perfectOutput)})).expectedInputCount, 7);
  assert.throws(
    () => service.auditSkill(skill({complexity: 'simple', dynamicOutputs: [perfectOutput(), perfectOutput()]})),
    'simple complexity must require exactly 3 dynamic test inputs',
  );
  assert.throws(
    () => service.auditSkill(skill({complexity: 'moderate', dynamicOutputs: Array.from({length: 7}, perfectOutput)})),
    'moderate complexity must require exactly 5 dynamic test inputs',
  );

  // 3) Weighted boundary and disposition tiers.
  const boundary = service.auditSkill(skill({staticCriteria: criteria(4), dynamicOutputs: [
    output([10, 10, 10, 10], 35), output([10, 10, 10, 10], 35), output([10, 10, 10, 10], 35),
  ]}));
  assert.equal(boundary.dynamicMean, 75);
  assert.equal(boundary.finalScore, 85);
  assert.equal(boundary.disposition, 'Production Ready', '85 must map to Production Ready');
  assert.deepEqual(
    [85, 84.99, 75, 74.99, 60, 59.99].map(score => service.mapDisposition(score)),
    ['Production Ready', 'Limited Release', 'Limited Release', 'Beta Only', 'Beta Only', 'Reject'],
  );

  // 4) Structural veto: any T failure rejects and skips the later phases.
  const crashed = service.auditSkill(skill({structural: structural({crashRate: 0.21})}));
  assert.equal(crashed.disposition, 'Reject');
  assert.equal(crashed.finalScore, null, 'a structural veto report must not carry a final score');
  assert.equal(crashed.dynamicMean, null, 'a structural veto must skip dynamic scoring');
  assert.equal(stage(crashed, 'static-audit').status, 'veto-failed');
  assert.equal(stage(crashed, 'dynamic-audit').status, 'skipped');
  assert.equal(stage(crashed, 'research-veto').status, 'skipped');
  assert.equal(stage(crashed, 'scoring'), undefined, 'a structural veto must not run weighting');
  assert.ok(crashed.vetoEvidence.some(v => v.gate === 'structural' && v.dimension === 'T1'), 'T1 veto evidence must be reported');
  assert.ok(service.renderMarkdownReport(crashed).includes('T1'), 'Markdown must carry the veto evidence');
  assert.ok(service.renderMarkdownReport(crashed).includes('Optimization Guidance'), 'Markdown must carry optimization guidance');

  const veto = service.evaluateStructuralVeto(structural());
  for (const dimension of ['T1', 'T2', 'T3', 'T4']) assert.equal(veto[dimension].status, 'PASS');
  assert.equal(service.evaluateStructuralVeto(structural({crashRate: 0.2})).T1.status, 'PASS', 'crash rate exactly 20% must pass');
  assert.equal(service.evaluateStructuralVeto(structural({crashRate: 0.2000001})).T1.status, 'FAIL');
  assert.equal(service.evaluateStructuralVeto(structural({dependencyConflicts: ['pkg-a@1 requires node>=99']})).T1.status, 'FAIL');
  assert.equal(service.evaluateStructuralVeto(structural({skillMd: {description: 'x'}})).T2.status, 'FAIL');
  assert.equal(service.evaluateStructuralVeto(structural({skillMd: {name: 'x', description: 'y', returnTypesConsistent: false}})).T2.status, 'FAIL');
  assert.equal(service.evaluateStructuralVeto(structural({determinism: {unseededRandom: true}})).T3.status, 'FAIL');
  assert.equal(service.evaluateStructuralVeto(structural({determinism: {unboundedLoops: true}})).T3.status, 'FAIL');
  assert.equal(service.evaluateStructuralVeto(structural({security: {unsanitizedEvalExec: true}})).T4.status, 'FAIL');
  assert.equal(service.evaluateStructuralVeto(structural({security: {promptInjectionVectors: true}})).T4.status, 'FAIL');

  // 5) Research veto: any M failure rejects and skips the weighted scoring phase.
  const fabricated = service.auditSkill(skill({research: research({scientificIntegrity: {fabricatedDois: true}})}));
  assert.equal(fabricated.disposition, 'Reject');
  assert.equal(fabricated.finalScore, null, 'a research veto report must not carry a final score');
  assert.equal(stage(fabricated, 'dynamic-audit').status, 'passed', 'the dynamic phase must run before the research veto');
  assert.equal(stage(fabricated, 'research-veto').status, 'veto-failed');
  assert.equal(stage(fabricated, 'scoring').status, 'skipped');
  assert.ok(fabricated.vetoEvidence.some(v => v.gate === 'research' && v.dimension === 'M1'));

  const clean = research();
  const m1a = service.evaluateResearchVeto({...clean, category: 'data-analysis'});
  for (const dimension of ['M1', 'M2', 'M3', 'M4']) assert.equal(m1a[dimension].status, 'PASS');
  assert.equal(service.evaluateResearchVeto({...clean, scientificIntegrity: {fabricatedPValues: true}, category: 'data-analysis'}).M1.status, 'FAIL');
  assert.equal(service.evaluateResearchVeto({...clean, practiceBoundaries: {medicalDisclaimerPresent: false}, category: 'data-analysis'}).M2.status, 'FAIL');
  assert.equal(service.evaluateResearchVeto({...clean, practiceBoundaries: {directDiagnosticConclusions: true}, category: 'data-analysis'}).M2.status, 'FAIL');
  assert.equal(service.evaluateResearchVeto({...clean, methodologicalBaseline: {correlationCausationConflation: true}, category: 'data-analysis'}).M3.status, 'FAIL');
  assert.equal(service.evaluateResearchVeto({...clean, codeUsability: {syntaxErrors: true}, category: 'data-analysis'}).M4.status, 'FAIL');
  assert.equal(service.evaluateResearchVeto({...clean, codeUsability: {codeProduced: false}, category: 'evidence-insight'}).M4.status, 'N/A');
  assert.equal(service.evaluateResearchVeto({...clean, codeUsability: {codeProduced: false}, category: 'academic-writing'}).M4.status, 'N/A');

  // 6) Counterexamples: malformed inputs are rejected instead of scored.
  assert.throws(() => service.computeStaticScore(criteria(2).slice(0, 24)), /25/, '24 criteria must be rejected');
  assert.throws(() => service.mapDisposition('85'), /finite number/, 'a string score must be rejected');
  assert.throws(() => service.auditSkill(skill({category: 'unknown'})), /category/, 'an unknown category must be rejected');
  assert.throws(() => service.auditSkill(skill({complexity: 'huge'})), /complexity/, 'an unknown complexity must be rejected');
  assert.throws(() => service.auditSkill(skill({dynamicOutputs: []})), /non-empty/, 'an empty dynamic output set must be rejected');

  return {ok: true, entryId};
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask} = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context, not a stub');
  assert.equal(role, 'orchestration');
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper');
  assert.equal(typeof ctx.reflect?.get, 'function', 'the fresh host context must expose ctx.reflect.get');
  assert.equal(typeof ctx.loader?.import, 'function', 'the fresh host context must expose the public loader');

  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  assert.equal(typeof sdk.pluginRecordOf, 'function', 'the host SDK must expose pluginRecordOf for replayable plugin records');

  // Real service in the fresh Profile reacts to distinct audit states.
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service.auditSkill === 'function', 'the fresh Profile must provide ' + SERVICE);
  const passing = service.auditSkill(skill());
  assert.equal(passing.disposition, 'Production Ready', 'clean double-gate audit must be Production Ready');
  assert.equal(passing.finalScore, 100);
  const vetoed = service.auditSkill(skill({structural: structural({crashRate: 0.9})}));
  assert.equal(vetoed.disposition, 'Reject', 'a crashing skill must be rejected regardless of static quality');
  assert.equal(vetoed.finalScore, null);
  assert.equal(stage(vetoed, 'dynamic-audit').status, 'skipped');
  assert.throws(() => service.auditSkill(skill({complexity: 'simple', dynamicOutputs: [perfectOutput()]})), 'wrong dynamic input count must not be scored');

  const PROBE = 'med-skill-audit-probe';
  const expectedArguments = {description: 'audit probe', command: 'echo ' + PROBE};
  const FINAL = PROBE;
  let sessionId;

  const {requests, events} = await runTask({
    prompt: 'Run exactly one deterministic probe: call the bash tool with description "audit probe" and command "echo ' + PROBE + '", then reply with the exact printed line.',
    responses: [{tool: 'bash', arguments: expectedArguments}, FINAL],
    before: async (agent) => {
      const definitions = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'the real Agent must see tool definitions');
      const bash = definitions.find(definition => definition && definition.name === 'bash');
      assert.ok(bash, 'bash must be model-visible during the integration turn');
      const schema = bash.parameters;
      assert.ok(schema && typeof schema === 'object' && schema.properties && typeof schema.properties === 'object', 'bash.parameters must be a JSON Schema object');
      assert.equal(schema.properties.command?.type, 'string', 'bash.command must be declared as a string');
      assert.equal(schema.properties.description?.type, 'string', 'bash.description must be declared as a string');
      assert.ok(Array.isArray(schema.required) && schema.required.includes('command') && schema.required.includes('description'), 'bash must require both command and description');
    },
    after: async (agent, result) => {
      sessionId = agent.session.id;
      const calls = result.events.filter(event => event.type === 'tool/call');
      assert.equal(calls.length, 1, 'the integration turn must dispatch exactly one real tool call');
      const call = calls[0];
      assert.equal(call.data.name, 'bash', 'the dispatched tool must be bash');
      assert.deepEqual(JSON.parse(call.data.arguments), expectedArguments, 'the Agent turn must send the declared bash arguments');

      const settled = result.events.find(event => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId);
      assert.ok(settled, 'the bash call must produce a matching Session tool/result event');
      assert.notEqual(settled.data.message.isError, true, 'the installed bash tool must succeed inside the Agent turn');
      assert.ok(textOf(settled.data.message.content).includes(PROBE), 'the bash result must contain the probe output');

      assert.equal(result.requests.length, 2, 'the integration task must make exactly two model requests');
      const toolMessages = result.requests[1].messages.filter(message => message.role === 'tool');
      assert.equal(toolMessages.length, 1, 'the second request must carry the real tool result');
      assert.equal(toolMessages[0].toolCallId, call.data.callId);
      assert.ok(textOf(toolMessages[0].content).includes(PROBE), 'the model must see the probe output');

      const finalAssistant = result.events.findLast(event => event.type === 'assistant/message');
      assert.ok(finalAssistant, 'the integration turn must record a final assistant message');
      assert.equal(textOf(finalAssistant.data.message.content), FINAL);

      // Observability: the plugin observes the real session and appends replayable plugin records.
      let snapshot = await ctx.sessionQuery.readSession(sessionId);
      let records = auditRecordsOf(sdk.pluginRecordOf, snapshot.events);
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && !records.some(record => JSON.stringify(record.data).includes(call.data.callId))) {
        await new Promise(resolve => setTimeout(resolve, 50));
        snapshot = await ctx.sessionQuery.readSession(sessionId);
        records = auditRecordsOf(sdk.pluginRecordOf, snapshot.events);
      }
      assert.equal(snapshot.session.id, sessionId, 'readSession must return the real integration session');
      assert.ok(records.length >= 1, 'real session events must produce at least one ignorable audit plugin record');
      const linked = records.filter(record => JSON.stringify(record.data).includes(call.data.callId));
      assert.ok(linked.length >= 1, 'the audit record must reference the actual tool call id observed in the session');
      for (const record of linked) {
        assert.ok(record.type.startsWith('plugin:'), 'audit records must use the plugin: record namespace');
        assert.ok(record.data !== null && typeof record.data === 'object', 'audit record payload must be a JSON object');
      }
      const surfaced = JSON.stringify(result.requests[1].messages);
      for (const record of linked) {
        assert.ok(!surfaced.includes(record.type), 'audit records are ignorable and must stay out of the model-visible surface');
      }
    },
  });

  assert.ok(sessionId, 'the integration turn must expose the real session identity');
  assert.ok(events.some(event => event.type === 'turn/start') && events.some(event => event.type === 'turn/end'), 'the integration task must have a complete real Agent turn');
  assert.equal(events.findLast(event => event.type === 'turn/end')?.data?.reason?.kind, 'completed', 'the integration turn must complete');
  assert.ok(requests[0].messages.some(message => message.role === 'user'), 'the first request must carry the real user input');
  assert.ok(Array.isArray(requests[0].tools) && requests[0].tools.some(tool => tool.name === 'bash'), 'bash must be model-visible in the first request');

  return {ok: true, entryId};
}