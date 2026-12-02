/**
 * Independent acceptance checks for the HealthFlow-style orchestration entry.
 *
 * Integration choice (frozen for the repair): keep the native DSH Agent loop and
 * its AgentFactory untouched. The plugin provides one uniquely named mechanism
 * service and one model-visible tool backed by that service. The tool receives a
 * real task profile request, runs the service retrieval/plan mechanism, and the
 * resulting plan text becomes part of the next real model request in the turn.
 *
 * runtimeCheck binds paper behavior: PROFILEANDDETECTRISK, type-gated retrieval,
 * conflict-set resolution, global K / per-type Ktype budgets, normalized additive
 * scoring, plan feedback carry-over, evaluator threshold and Nmax, outcome-aware
 * reflection (success/failed/recovered), and retire/update lifecycle actions.
 *
 * integrationCheck uses runTask with a deterministic model response: one tool
 * call followed by a text answer. It asserts that the service-derived plan is
 * visible in the tool result of the real Agent turn, that ineligible memories do
 * not leak into the plan, and that tool/result events were actually produced.
 */

const CORE_METHODS = ['profileTask', 'retrieve', 'planRequest', 'recordAttempt', 'reflect'];
const REQUIRED_METHODS = [...CORE_METHODS, 'applyLifecycle', 'createOrchestrator'];

function coreServiceCandidates(ctx) {
  const found = [];
  const props = ctx.reflect && ctx.reflect.props ? ctx.reflect.props : {};
  for (const name of Object.keys(props)) {
    let value;
    try {
      value = ctx.reflect.get(name, false);
    } catch {
      continue;
    }
    if (!value || typeof value !== 'object') continue;
    if (CORE_METHODS.every((method) => typeof value[method] === 'function')) {
      found.push({ name, service: value });
    }
  }
  return found;
}

function resolveMechanismService(ctx, assert) {
  const found = coreServiceCandidates(ctx);
  const names = found.map((item) => item.name).join(', ') || '(none)';
  assert.equal(
    found.length,
    1,
    'exactly one HealthFlow orchestration service must be registered via ctx.provide (found: ' + names + ')'
  );
  const { name, service } = found[0];
  assert.ok(
    /^healthflow/i.test(name),
    'the orchestration service must keep a unique healthflow* service name, got "' + name + '"'
  );
  for (const method of REQUIRED_METHODS) {
    assert.equal(
      typeof service[method],
      'function',
      'service.' + method + '() must be exposed; the host needs the profiler, bounded retrieval, plan builder, attempt loop, reflection and lifecycle operations'
    );
  }
  assert.ok(
    service.config && typeof service.config === 'object',
    'service.config must expose the normalized loop configuration so the host can inspect the effective thresholds'
  );
  assert.equal(service.config.maxAttempts, 3, 'paper reference Nmax is 3 attempts');
  assert.equal(service.config.successThreshold, 0.8, 'paper reference evaluator success threshold is 0.8');
  assert.equal(service.config.retrievalBudget, 6, 'paper reference global retrieval budget K is 6');
  assert.equal(service.config.perTypeBudget, 2, 'paper reference per-type retrieval budget Ktype is 2');
  return service;
}

function sortedTags(profile) {
  return [...profile.riskTags].sort().join(',');
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', 'entry role must be orchestration');
  const service = resolveMechanismService(ctx, assert);

  // PROFILEANDDETECTRISK: derive EHR risks from schema tags, keep declared risks
  // without duplicates, and preserve failure modes.
  const task = {
    taskFamily: 'predictive_modeling',
    datasetSignature: 'mimic-iv-demo',
    schemaTags: ['patient_id', 'admission_time', 'target_outcome'],
    riskTags: [],
    failureModes: ['class_imbalance'],
  };
  const profile = service.profileTask(task);
  assert.equal(sortedTags(profile), 'patient_level_split,target_leakage', 'patient and temporal-target schema tags must derive both EHR risks');
  assert.equal(profile.riskTags.length, 2, 'derived risk tags must not be duplicated');
  assert.equal(profile.failureModes.join(','), 'class_imbalance', 'failure modes must be preserved in the task context');

  const noTarget = service.profileTask({ taskFamily: 'phenotyping', schemaTags: ['patient_id', 'admission_time'], riskTags: [] });
  assert.equal(sortedTags(noTarget), 'patient_level_split', 'without a target/outcome tag only the patient-level risk is derivable');

  const declared = service.profileTask({
    taskFamily: 'reporting',
    schemaTags: ['admission_time', 'target_outcome'],
    riskTags: ['target_leakage'],
  });
  assert.equal(declared.riskTags.length, 1, 'a declared risk must not be repeated as a derived risk');
  assert.equal(sortedTags(declared), 'target_leakage', 'declared risks must be preserved');

  assert.throws(() => service.profileTask({}), TypeError, 'a task without taskFamily must be rejected');

  // Memory pool: the high/low pair shares one conflict set; the third safeguard
  // is eligible but must lose to the per-type budget. The remaining four entries
  // are eligibility counterexamples.
  const memories = [
    {
      id: 'hf-saf-high',
      type: 'safeguard',
      routingCategory: 'preprocessing',
      applicabilityScope: 'task',
      taskFamily: 'predictive_modeling',
      datasetSignature: 'mimic-iv-demo',
      schemaTags: ['patient_id'],
      riskTags: ['target_leakage'],
      confidence: 0.9,
    },
    {
      id: 'hf-saf-low',
      type: 'safeguard',
      routingCategory: 'preprocessing',
      applicabilityScope: 'task',
      taskFamily: 'predictive_modeling',
      datasetSignature: 'mimic-iv-demo',
      schemaTags: ['patient_id'],
      riskTags: ['target_leakage'],
      confidence: 0.4,
    },
    {
      id: 'hf-saf-cohort',
      type: 'safeguard',
      routingCategory: 'cohort',
      applicabilityScope: 'task',
      taskFamily: 'predictive_modeling',
      datasetSignature: 'mimic-iv-demo',
      schemaTags: ['patient_id'],
      riskTags: ['patient_level_split'],
      confidence: 0.7,
    },
    {
      id: 'hf-saf-third',
      type: 'safeguard',
      routingCategory: 'privacy',
      applicabilityScope: 'task',
      taskFamily: 'predictive_modeling',
      datasetSignature: 'mimic-iv-demo',
      schemaTags: ['patient_id'],
      riskTags: ['target_leakage'],
      confidence: 0.6,
    },
    {
      id: 'hf-saf-unrelated',
      type: 'safeguard',
      routingCategory: 'reporting',
      applicabilityScope: 'task',
      taskFamily: 'reporting',
      datasetSignature: 'mimic-iv-demo',
      schemaTags: ['patient_id'],
      riskTags: ['data_quality'],
      confidence: 1,
    },
    {
      id: 'hf-wf-a',
      type: 'workflow',
      routingCategory: 'pipeline',
      applicabilityScope: 'task',
      taskFamily: 'predictive_modeling',
      datasetSignature: 'mimic-iv-demo',
      schemaTags: ['patient_id'],
      riskTags: [],
      confidence: 0.8,
    },
    {
      id: 'hf-wf-b',
      type: 'workflow',
      routingCategory: 'validation',
      applicabilityScope: 'task',
      taskFamily: 'predictive_modeling',
      datasetSignature: 'mimic-iv-demo',
      schemaTags: ['patient_id'],
      riskTags: [],
      confidence: 0.6,
    },
    {
      id: 'hf-wf-other',
      type: 'workflow',
      routingCategory: 'pipeline',
      applicabilityScope: 'task',
      taskFamily: 'phenotyping',
      datasetSignature: 'mimic-iv-demo',
      schemaTags: ['patient_id'],
      riskTags: [],
      confidence: 1,
    },
    {
      id: 'hf-anchor',
      type: 'dataset_anchor',
      routingCategory: 'schema',
      applicabilityScope: 'dataset',
      taskFamily: 'predictive_modeling',
      datasetSignature: 'mimic-iv-demo',
      schemaTags: ['patient_id'],
      riskTags: [],
      confidence: 0.8,
    },
    {
      id: 'hf-anchor-wrong',
      type: 'dataset_anchor',
      routingCategory: 'schema',
      applicabilityScope: 'dataset',
      taskFamily: 'predictive_modeling',
      datasetSignature: 'other-hospital',
      schemaTags: ['patient_id'],
      riskTags: [],
      confidence: 1,
    },
    {
      id: 'hf-code',
      type: 'code_snippet',
      routingCategory: 'feature',
      applicabilityScope: 'operation',
      taskFamily: 'predictive_modeling',
      datasetSignature: 'mimic-iv-demo',
      schemaTags: ['admission_time'],
      riskTags: [],
      confidence: 0.6,
    },
    {
      id: 'hf-code-off',
      type: 'code_snippet',
      routingCategory: 'cohort',
      applicabilityScope: 'operation',
      taskFamily: 'predictive_modeling',
      datasetSignature: 'mimic-iv-demo',
      schemaTags: ['insurance_type'],
      riskTags: [],
      confidence: 1,
    },
  ];

  // Conflict resolution is isolated with a two-entry pool.
  const conflictPair = service.retrieve([memories[0], memories[1]], profile);
  assert.equal(conflictPair.length, 1, 'one (type, routingCategory, applicabilityScope) conflict set admits only one memory');
  assert.equal(conflictPair[0].id, 'hf-saf-high', 'the highest-scoring member of a conflict set must win');

  // Normalized additive score with the reference uniform weights:
  // 0.2*(task 1 + dataset 1 + schema 1 + risk 1 + confidence 0.9) = 0.98.
  const high = conflictPair[0];
  assert.ok(Math.abs(high.score - 0.98) < 1e-9, 'uniform weights must produce 0.98 for the fully compatible 0.9-confidence safeguard, got ' + high.score);

  // The loser is independently scored to verify the confidence term.
  const lowOnly = service.retrieve([memories[1]], profile);
  assert.equal(lowOnly.length, 1, 'a single eligible memory is retrievable');
  assert.ok(Math.abs(lowOnly[0].score - 0.88) < 1e-9, 'the 0.4-confidence twin must score 0.88 under the same weights, got ' + lowOnly[0].score);

  // Full pool under the reference configuration.
  const selected = service.retrieve(memories, profile);
  const selectedIds = selected.map((item) => item.id);
  const countType = (type) => selected.filter((item) => item.type === type).length;
  assert.equal(selected.length, 6, 'the reference configuration must return six memories for this pool');
  assert.equal(countType('safeguard'), 2, 'Ktype=2 must cap safeguards');
  assert.equal(countType('workflow'), 2, 'Ktype=2 must cap workflows');
  assert.equal(countType('dataset_anchor'), 1, 'only the exact-dataset anchor is eligible');
  assert.equal(countType('code_snippet'), 1, 'only the schema-overlapping snippet is eligible');
  assert.ok(!selectedIds.includes('hf-saf-low'), 'the lower-scoring twin must be excluded from the conflict set');
  assert.ok(!selectedIds.includes('hf-saf-third'), 'a third eligible safeguard must be excluded by Ktype=2');
  assert.ok(!selectedIds.includes('hf-saf-unrelated'), 'a safeguard without shared active risk must be ineligible');
  assert.ok(!selectedIds.includes('hf-wf-other'), 'a workflow from another task family must be ineligible');
  assert.ok(!selectedIds.includes('hf-anchor-wrong'), 'a dataset anchor must match the dataset signature exactly');
  assert.ok(!selectedIds.includes('hf-code-off'), 'a code snippet without schema or risk overlap must be ineligible');

  // Global retrieval budget with a custom loop: top-scored memories after the
  // conflict and per-type gates fill exactly K=3 slots.
  const globalLoop = service.createOrchestrator({ retrievalBudget: 3, perTypeBudget: 2 });
  const globalSelected = globalLoop.retrieve(memories, profile);
  assert.equal(globalSelected.length, 3, 'a configured global retrieval budget K=3 must bound the planning context');
  assert.equal(
    globalSelected.map((item) => item.id).sort().join(','),
    'hf-anchor,hf-saf-cohort,hf-saf-high',
    'global K=3 must admit the three highest-scoring memories after conflict and per-type gating'
  );

  // Per-type budget Ktype=1 with K=4 admits one memory of each eligible type.
  const onePerType = service.createOrchestrator({ retrievalBudget: 4, perTypeBudget: 1 });
  const onePerTypeSelected = onePerType.retrieve(memories, profile);
  assert.equal(
    onePerTypeSelected.map((item) => item.id).sort().join(','),
    'hf-anchor,hf-code,hf-saf-high,hf-wf-a',
    'Ktype=1 must admit at most one memory per type and K=4 must then be filled by the best remaining type'
  );

  // No dataset signature means no dataset anchor can be admitted.
  const noDataset = service.profileTask({ taskFamily: 'predictive_modeling', schemaTags: ['patient_id'] });
  assert.equal(noDataset.datasetSignature, null, 'a missing dataset signature must be represented as null');
  const noDatasetAnchors = service.retrieve(memories, noDataset).filter((item) => item.type === 'dataset_anchor');
  assert.equal(noDatasetAnchors.length, 0, 'dataset anchors must never be retrieved without an exact dataset signature');

  // Plan generation carries the risk-matched safeguards and previous feedback.
  const loop = service.createOrchestrator({});
  const feedback = {
    status: 'needs_retry',
    score: 0.4,
    failureType: 'leakage',
    violatedConstraints: ['target_leakage'],
    repairInstructions: ['fit imputer on train only'],
  };
  const plan = loop.planRequest({ task, context: profile, retrieved: selected, previousFeedback: feedback, attemptIndex: 1 });
  assert.equal(plan.attemptIndex, 1, 'the plan must carry the current attempt index');
  assert.equal(
    [...plan.constraints].sort().join(','),
    'hf-saf-cohort,hf-saf-high',
    'risk-matched safeguards must become execution constraints'
  );
  assert.equal(
    plan.previousFeedback.repairInstructions.join(','),
    'fit imputer on train only',
    'the plan must carry the previous evaluator repair instructions'
  );
  assert.equal(plan.previousFeedback.status, 'needs_retry', 'the plan must carry the previous evaluator status');
  assert.throws(() => loop.planRequest({ context: profile }), TypeError, 'a plan without a task must be rejected');
  assert.throws(
    () => loop.planRequest({ task, context: profile, previousFeedback: { status: 'maybe' } }),
    TypeError,
    'an unknown evaluator status must be rejected'
  );

  // Attempt loop: Nmax, threshold boundary, evaluator stop, trace retention.
  const budgetLoop = service.createOrchestrator({ maxAttempts: 2, successThreshold: 0.8 });
  assert.equal(budgetLoop.config.maxAttempts, 2, 'a custom Nmax must be normalized into the loop configuration');
  let decision = budgetLoop.recordAttempt({
    plan: 'p1',
    trace: { steps: ['load', 'fit'] },
    verdict: { ...feedback },
  });
  assert.equal(decision.stop, false, 'the first failed attempt must continue while below Nmax');
  assert.equal(budgetLoop.state.attempts[0].verdict.failureType, 'leakage', 'the structured evaluator failure type must be preserved');
  assert.equal(
    budgetLoop.state.attempts[0].trace.steps.join(','),
    'load,fit',
    'the executor trace of each attempt must be retained for trajectory-level reflection'
  );
  decision = budgetLoop.recordAttempt({ plan: 'p2', trace: { steps: ['load'] }, verdict: { status: 'needs_retry', score: 0.6 } });
  assert.equal(decision.stop, true, 'reaching Nmax=2 must stop the loop');
  assert.equal(budgetLoop.state.attempts.length, 2, 'exactly Nmax attempts are recorded');
  assert.equal(budgetLoop.state.terminalVerdict.status, 'needs_retry', 'the terminal verdict is the last failed verdict');

  const thresholdLoop = service.createOrchestrator({ maxAttempts: 3, successThreshold: 0.8 });
  decision = thresholdLoop.recordAttempt({ plan: 'p1', verdict: { status: 'success', score: 0.79 } });
  assert.equal(decision.stop, false, 'success below successThreshold must not be accepted');
  decision = thresholdLoop.recordAttempt({ plan: 'p2', verdict: { status: 'success', score: 0.8 } });
  assert.equal(decision.stop, true, 'a score exactly at successThreshold must be accepted');
  assert.equal(thresholdLoop.state.attempts.length, 2, 'acceptance must stop further attempts');
  assert.equal(thresholdLoop.state.terminalVerdict.score, 0.8, 'the accepted terminal verdict must keep the boundary score');

  const stopLoop = service.createOrchestrator({});
  decision = stopLoop.recordAttempt({ plan: 'p1', verdict: { status: 'stop', score: 0.3 } });
  assert.equal(decision.stop, true, 'an evaluator stop verdict must terminate the loop immediately');
  assert.equal(stopLoop.state.attempts.length, 1, 'an evaluator stop records the attempt before stopping');
  assert.throws(
    () => stopLoop.recordAttempt({ plan: 'bad', verdict: { status: 'maybe' } }),
    TypeError,
    'an invalid evaluator verdict must be rejected without being recorded'
  );
  assert.equal(stopLoop.state.attempts.length, 1, 'a rejected verdict must not corrupt the attempt history');

  // Reflection: outcome-aware permissible memory types (paper Eq. 3).
  const reflectionLoop = service.createOrchestrator({});
  const newMemories = [
    { id: 'mem-safeguard', type: 'safeguard' },
    { id: 'mem-workflow', type: 'workflow' },
    { id: 'mem-anchor', type: 'dataset_anchor' },
    { id: 'mem-code', type: 'code_snippet' },
  ];

  const failed = reflectionLoop.reflect({ terminalVerdict: { status: 'needs_retry', score: 0.2 }, newMemories });
  assert.equal(failed.outcome, 'failed', 'a failed terminal verdict must be classified failed');
  assert.equal(failed.allowedTypes.sort().join(','), 'safeguard', 'failed trajectories may write back only safeguards');
  assert.equal(failed.accepted.map((memory) => memory.id).join(','), 'mem-safeguard', 'a failed trajectory must accept the safeguard');
  assert.equal(failed.rejected.length, 3, 'a failed trajectory must reject procedural and anchor memories');

  const success = reflectionLoop.reflect({
    terminalVerdict: { status: 'success', score: 0.9 },
    recovered: false,
    newMemories,
  });
  assert.equal(success.outcome, 'success', 'an uncomplicated success must be classified success');
  assert.equal(
    success.allowedTypes.sort().join(','),
    'code_snippet,dataset_anchor,workflow',
    'successful trajectories may write back procedures, anchors and snippets'
  );
  assert.equal(
    success.accepted.map((memory) => memory.id).sort().join(','),
    'mem-anchor,mem-code,mem-workflow',
    'a successful trajectory must accept its procedural and anchor memories and reject the safeguard'
  );

  const recovered = reflectionLoop.reflect({
    terminalVerdict: { status: 'success', score: 0.9 },
    recovered: true,
    newMemories,
  });
  assert.equal(recovered.outcome, 'recovered', 'a success reached only after evaluator-triggered repair must be classified recovered');
  assert.equal(
    recovered.allowedTypes.sort().join(','),
    'code_snippet,safeguard,workflow',
    'recovered trajectories may write back a safeguard plus supported procedural memories (Eq. 3)'
  );
  assert.equal(
    recovered.accepted.map((memory) => memory.id).sort().join(','),
    'mem-code,mem-safeguard,mem-workflow',
    'a recovered trajectory must accept safeguard/procedural memories and must not accept a dataset anchor'
  );
  assert.equal(recovered.rejected.map((memory) => memory.id).join(','), 'mem-anchor', 'a recovered trajectory must reject the dataset anchor');

  // Lifecycle: retire removes exactly the named memory; update clamps confidence.
  const lifecycleMemories = [
    { id: 'm-retire', confidence: 0.5 },
    { id: 'm-boost', confidence: 0.95 },
    { id: 'm-drop', confidence: 0.05 },
    { id: 'm-keep', confidence: 0.5 },
  ];
  const kept = service.applyLifecycle(lifecycleMemories, [
    { id: 'm-retire', action: 'retire' },
    { id: 'm-boost', action: 'strengthen' },
    { id: 'm-drop', action: 'weaken' },
    { id: 'm-missing', action: 'retire' },
  ]);
  const keptById = new Map(kept.map((memory) => [memory.id, memory]));
  assert.equal(kept.length, 3, 'retire must remove exactly the named memory');
  assert.ok(!keptById.has('m-retire'), 'retired memories must be absent from the next memory state');
  assert.equal(keptById.get('m-boost').confidence, 1, 'strengthen must clamp confidence at 1');
  assert.equal(keptById.get('m-drop').confidence, 0, 'weaken must clamp confidence at 0');
  assert.equal(keptById.get('m-keep').confidence, 0.5, 'memories absent from lifecycle updates must be retained unchanged');
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function toolResultText(request) {
  const parts = [];
  for (const message of request.messages ?? []) {
    if (!message || message.role !== 'tool') continue;
    parts.push(messageText(message.content));
  }
  return parts.join('\n');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', 'entry role must be orchestration');
  const service = resolveMechanismService(ctx, assert);

  const tools = ctx.reflect.get('tools', false);
  assert.ok(tools && typeof tools.definitions === 'function', 'the real host tools service must be available');
  const definitions = tools.definitions();
  assert.ok(Array.isArray(definitions), 'the host tool registry must expose its visible definitions');
  const candidates = definitions.filter((definition) => definition && /healthflow/i.test(String(definition.name)));
  assert.equal(
    candidates.length,
    1,
    'the plugin must register exactly one model-visible healthflow* tool backed by the orchestration service (found: ' +
      candidates.map((definition) => definition.name).join(', ') +
      ')'
  );
  const tool = candidates[0];

  const task = {
    taskFamily: 'predictive_modeling',
    datasetSignature: 'mimic-iv-demo',
    schemaTags: ['patient_id', 'admission_time', 'target_outcome'],
    riskTags: [],
    failureModes: ['class_imbalance'],
  };
  const memories = [
    {
      id: 'hf-check-safeguard',
      type: 'safeguard',
      routingCategory: 'preprocessing',
      applicabilityScope: 'task',
      taskFamily: 'predictive_modeling',
      datasetSignature: 'mimic-iv-demo',
      schemaTags: ['patient_id'],
      riskTags: ['target_leakage'],
      confidence: 0.9,
    },
    {
      id: 'hf-check-wrong-anchor',
      type: 'dataset_anchor',
      routingCategory: 'schema',
      applicabilityScope: 'dataset',
      taskFamily: 'predictive_modeling',
      datasetSignature: 'other-hospital',
      schemaTags: ['patient_id'],
      riskTags: [],
      confidence: 1,
    },
    {
      id: 'hf-check-other-workflow',
      type: 'workflow',
      routingCategory: 'pipeline',
      applicabilityScope: 'task',
      taskFamily: 'phenotyping',
      datasetSignature: 'mimic-iv-demo',
      schemaTags: ['patient_id'],
      riskTags: [],
      confidence: 1,
    },
    {
      id: 'hf-check-insurance-snippet',
      type: 'code_snippet',
      routingCategory: 'cohort',
      applicabilityScope: 'operation',
      taskFamily: 'predictive_modeling',
      datasetSignature: 'mimic-iv-demo',
      schemaTags: ['insurance_type'],
      riskTags: [],
      confidence: 1,
    },
  ];
  const previousFeedback = {
    status: 'needs_retry',
    score: 0.4,
    failureType: 'leakage',
    violatedConstraints: ['target_leakage'],
    repairInstructions: ['fit imputer on train only'],
  };

  let serviceProfile = null;
  let turn = null;
  const result = await runTask({
    prompt: 'Drive one real predictive-modeling task with ' + tool.name + ' and apply the returned governed plan.',
    responses: [
      {
        tool: tool.name,
        arguments: { task, memories, previousFeedback, attemptIndex: 1 },
      },
      'Applied the governed HealthFlow plan to the task.',
    ],
    before(agent) {
      serviceProfile = service.profileTask(task);
      assert.equal(
        sortedTags(serviceProfile),
        'patient_level_split,target_leakage',
        'the real service must derive both EHR risks for the integration task'
      );
      assert.ok(agent && typeof agent.followup === 'function', 'runTask must provide a real native Agent');
    },
    after(agent, observed) {
      turn = observed;
      const first = observed.requests[0];
      const names = (first.tools ?? []).map((item) => item && item.name);
      assert.ok(names.includes(tool.name), 'the healthflow tool must be model-visible in the real Agent request');

      const calls = observed.events.filter((event) => event.type === 'tool/call');
      const results = observed.events.filter((event) => event.type === 'tool/result');
      assert.equal(calls.length, 1, 'the real turn must record exactly one tool call event');
      assert.equal(results.length, 1, 'the real turn must record exactly one tool result event');

      const toolMessages = (observed.requests[1]?.messages ?? []).filter((message) => message && message.role === 'tool');
      assert.equal(toolMessages.length, 1, 'the second model request must contain exactly one tool result message');
      assert.equal(Boolean(toolMessages[0].isError), false, 'the healthflow tool must execute without error');
      const text = toolResultText(observed.requests[1]);
      assert.ok(text.length > 0, 'the tool result must carry model-visible text into the next request');
      assert.ok(text.includes('hf-check-safeguard'), 'the selected risk-matched safeguard must be present in the governed plan');
      assert.ok(
        text.includes('target_leakage') && text.includes('patient_level_split'),
        'the tool result must expose the derived EHR risk context of the plan'
      );
      assert.ok(
        text.includes('fit imputer on train only'),
        'the governed plan must carry the previous evaluator repair instruction into the next attempt'
      );
      assert.ok(!text.includes('hf-check-wrong-anchor'), 'an anchor from another dataset must not leak into the plan');
      assert.ok(!text.includes('hf-check-other-workflow'), 'a workflow from another task family must not leak into the plan');
      assert.ok(!text.includes('hf-check-insurance-snippet'), 'a code snippet without schema or risk overlap must not leak into the plan');
    },
  });

  assert.ok(turn, 'runTask must invoke the after(agent,{requests,events}) observation hook');
  assert.equal(result.requests.length, 2, 'the deterministic model must consume exactly one tool-call step and one final text step');
}