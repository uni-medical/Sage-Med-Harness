// LOCKED: false
/**
 * Independent acceptance for the MedRSI improvement-round orchestrator entry.
 *
 * Paper basis (MedRSI, arXiv:2609.24838v1, Sections 2.1-2.3):
 *  - H_r = (M, P, T^S_r): the reasoning model and the execution workflow stay fixed;
 *    only the stable tool registry may change across rounds.
 *  - Five-stage round: diagnosis (commit tau_i) -> priority q_i = e_i(1 + lambda c_i)
 *    with c_i = s_i / 4 -> capability-gap clustering / reflection buffer -> builder ->
 *    K later trial cohorts -> registration iff mean gain > delta and mean cost delta <= 0.
 *  - Labels stay withheld while diagnosis is committed; the evaluator sees them only afterwards.
 *
 * Every assertion below drives the real service registered in the loaded profile
 * (`ctx.reflect.get('medrsiLoopService')`); the integration check additionally uses real
 * Agent turns through `runTask`. Nothing here imports the fixture tests or builds a
 * synthetic plugin context.
 */

function readService(ctx, assert) {
  const service = ctx.reflect.get('medrsiLoopService');
  assert.ok(
    service && typeof service.startRound === 'function' && typeof service.prioritize === 'function',
    'the loaded profile must register the real medrsiLoopService orchestration service',
  );
  return service;
}

function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  const system = typeof request?.system === 'string' ? request.system : '';
  return `${system}\n${messages.map(messageText).join('\n')}`;
}

function requestToolNames(requests) {
  return requests.flatMap((request) => {
    const tools = Array.isArray(request?.tools) ? request.tools : [];
    return tools.map((tool) => tool?.name).filter((name) => typeof name === 'string');
  });
}

function closeTo(actual, expected, label, assert, tolerance = 1e-12) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected}, got ${actual}`,
  );
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration');
  const service = readService(ctx, assert);

  const failures = [];
  const step = async (label, fn) => {
    try {
      await fn();
    } catch (error) {
      failures.push(`${label}: ${error?.message ?? String(error)}`);
    }
  };
  const fixedModel = 'medrsi-fixed-model';
  const fixedWorkflow = 'medrsi-fixed-workflow';
  const cropTool = { id: 'optic_disc_crop', versionHash: 'vh-crop-1' };

  // 1. The five-stage requirement must reach the real system prompt.
  await step('system prompt', async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    const text = (assembled.sections || []).map((section) => String(section.text ?? '')).join('\n');
    for (const stage of ['diagnosis', 'prioriti', 'reflection', 'development', 'trialRegistration']) {
      assert.match(text, new RegExp(stage, 'i'), `the system prompt must describe the ${stage} stage`);
    }
  });

  // 2. Round state machine: committed diagnosis, withheld labels, fixed stage order.
  await step('round state machine', () => {
    const started = service.startRound({
      round: 0,
      modelId: fixedModel,
      workflowId: fixedWorkflow,
      stableTools: [cropTool],
    });
    assert.equal(started.stage, 'diagnosis', 'a round must start in the diagnosis stage');
    assert.match(String(started.registryHash), /^[a-f0-9]{64}$/, 'startRound must expose the registry version hash');
    assert.equal(service.snapshot().labelsRevealed, false, 'labels must be withheld during diagnosis');

    assert.throws(
      () => service.recordDiagnosis({ caseId: 'broken' }),
      'a diagnosis record without the executed tool calls and prediction must be rejected',
    );
    service.recordDiagnosis({
      caseId: 'case-advanced',
      toolCalls: [{ tool: 'optic_disc_crop', version: 'vh-crop-1', result: 'disc contour' }],
      prediction: { label: 0 },
      evidence: 'advanced disc damage',
    });
    assert.equal(service.snapshot().records.length, 1);

    let gate = null;
    try {
      service.advance('prioritization');
    } catch (error) {
      gate = error;
    }
    assert.ok(gate, 'a round must not advance to prioritization before labels are revealed');
    assert.match(String(gate.message), /label/i, `label gating must be reported clearly, got "${gate.message}"`);

    service.revealLabels();
    assert.equal(service.snapshot().labelsRevealed, true);
    assert.equal(service.advance('prioritization').stage, 'prioritization');
    assert.throws(
      () => service.recordDiagnosis({ caseId: 'late', toolCalls: [], prediction: { label: 1 } }),
      /diagnosis/i,
      'diagnosis records must only be accepted during the diagnosis stage',
    );
    assert.throws(() => service.advance('development'), 'stages must not be skipped');
    assert.equal(service.advance('reflection').stage, 'reflection');
    assert.equal(service.advance('development').stage, 'development');
    assert.equal(service.advance('trialRegistration').stage, 'trialRegistration');
    assert.throws(() => service.advance('diagnosis'), 'a completed round must not move backwards');
  });

  // 3. Priority q_i = e_i (1 + lambda * s_i/4); correct predictions get zero priority.
  await step('priority formula', () => {
    service.startRound({ round: 1, modelId: fixedModel, workflowId: fixedWorkflow, stableTools: [cropTool] });
    const priorityOf = (score) => {
      const selected = service.prioritize([
        { caseId: `case-${score}`, capabilityGap: 'gap', error: true, consequenceScore: score },
      ]);
      assert.equal(selected.length, 1, 'a failed case must enter the reflection buffer');
      return selected[0].priority;
    };
    const p0 = priorityOf(0);
    const p1 = priorityOf(1);
    const p2 = priorityOf(2);
    const p4 = priorityOf(4);
    assert.equal(p0, 1, 'a failure without clinical consequence keeps base priority 1');
    const lambda = p4 - 1;
    assert.ok(lambda > 0, 'the configuration must weight clinical consequence (lambda > 0)');
    closeTo(p1, 1 + lambda * 0.25, 'priority for consequence grade 1', assert);
    closeTo(p2, 1 + lambda * 0.5, 'priority for consequence grade 2', assert);
    const correct = service.prioritize([
      { caseId: 'case-correct', capabilityGap: 'gap', error: false, consequenceScore: 4 },
    ]);
    assert.equal(correct.length, 0, 'correct predictions must not enter the failure reflection buffer');
  });

  // 4. Reflection buffer: order by clinical priority, then round-robin across capability gaps.
  await step('reflection buffer', () => {
    service.startRound({ round: 2, modelId: fixedModel, workflowId: fixedWorkflow, stableTools: [cropTool] });
    const withinCluster = service.prioritize([
      { caseId: 'low-1', capabilityGap: 'g1', error: true, consequenceScore: 1 },
      { caseId: 'high-1', capabilityGap: 'g1', error: true, consequenceScore: 4 },
    ]);
    assert.ok(withinCluster.length >= 1);
    assert.equal(withinCluster[0].caseId, 'high-1', 'the higher clinical priority must be reflected on first');

    const buffer = service.prioritize([
      { caseId: 'seg-1', capabilityGap: 'seg', error: true, consequenceScore: 4 },
      { caseId: 'seg-2', capabilityGap: 'seg', error: true, consequenceScore: 4 },
      { caseId: 'meas-1', capabilityGap: 'meas', error: true, consequenceScore: 1 },
    ]);
    assert.ok(buffer.length >= 2, 'the default reflection budget must admit more than one failure');
    assert.equal(buffer[0].caseId, 'seg-1', 'the cluster with the most serious failure must be served first');
    assert.equal(buffer[1].caseId, 'meas-1', 'the second slot must come from another cluster (round-robin)');
  });

  // 5. Slow registration: K later cohorts, mean gain strictly above delta, no cost increase.
  await step('registration rule', () => {
    const pending = service.decideRegistration({ trialGains: [0.05, 0.05], trialCostDeltas: [0, 0] });
    assert.equal(pending.status, 'pending', 'a candidate with fewer than K cohorts must stay pending');
    assert.equal(pending.meanGain, null);

    const registered = service.decideRegistration({
      trialGains: [0.02, 0.015, 0.018],
      trialCostDeltas: [0, -0.01, 0],
    });
    assert.equal(registered.status, 'registered');
    closeTo(registered.meanGain, (0.02 + 0.015 + 0.018) / 3, 'mean trial gain', assert);

    const zeroCost = service.decideRegistration({
      trialGains: [0.02, 0.02, 0.02],
      trialCostDeltas: [0, 0, 0],
    });
    assert.equal(zeroCost.status, 'registered', 'an unchanged clinical cost (mean delta <= 0) must allow registration');

    const fading = service.decideRegistration({
      trialGains: [0.03, -0.01, -0.02],
      trialCostDeltas: [0, 0, 0],
    });
    assert.equal(fading.status, 'discarded', 'a discovery gain that fades across cohorts must be discarded');

    const costly = service.decideRegistration({
      trialGains: [0.02, 0.02, 0.02],
      trialCostDeltas: [0.01, 0, 0],
    });
    assert.equal(costly.status, 'discarded', 'a performance gain bought with higher clinical cost must be rejected');

    const registersAt = (gain) =>
      service.decideRegistration({ trialGains: [gain, gain, gain], trialCostDeltas: [0, 0, 0] }).status === 'registered';
    assert.equal(registersAt(0), false);
    let low = 0;
    let high = 0.1;
    for (let i = 0; i < 60; i += 1) {
      const mid = (low + high) / 2;
      if (registersAt(mid)) high = mid;
      else low = mid;
    }
    const delta = high;
    assert.ok(delta > 0 && delta < 0.05, `registration margin must be a small positive threshold, got ${delta}`);
    assert.equal(registersAt(delta - 1e-6), false, 'a mean gain below delta must not register');
    assert.equal(registersAt(delta + 1e-6), true, 'a mean gain above delta must register');
  });

  // 6. Registry version hash: deterministic, order independent, version sensitive.
  await step('registry hash', () => {
    const toolsA = [
      { id: 'optic_disc_crop', versionHash: 'vh-crop-1' },
      { id: 'cup_disc_seg', versionHash: 'vh-seg-2' },
    ];
    const h1 = service.startRound({
      round: 3,
      modelId: fixedModel,
      workflowId: fixedWorkflow,
      stableTools: toolsA,
    }).registryHash;
    const h2 = service.startRound({
      round: 4,
      modelId: fixedModel,
      workflowId: fixedWorkflow,
      stableTools: [...toolsA].reverse(),
    }).registryHash;
    assert.equal(h1, h2, 'the registry hash must not depend on descriptor order');
    const h3 = service.startRound({
      round: 5,
      modelId: fixedModel,
      workflowId: fixedWorkflow,
      stableTools: [{ id: 'optic_disc_crop', versionHash: 'vh-crop-9' }, toolsA[1]],
    }).registryHash;
    assert.notEqual(h1, h3, 'a changed tool version must change the registry version hash');
    assert.match(String(h1), /^[a-f0-9]{64}$/);
  });

  // 7. M and P stay fixed across the trajectory; only the stable registry changes.
  await step('fixed model and workflow', () => {
    const inputTools = [cropTool];
    service.startRound({ round: 6, modelId: fixedModel, workflowId: fixedWorkflow, stableTools: inputTools });
    inputTools.push({ id: 'injected_after_start', versionHash: 'vh-x' });
    assert.equal(
      service.snapshot().stableTools.length,
      1,
      'the round must snapshot the registry instead of aliasing the caller array',
    );

    let modelChange = null;
    try {
      modelChange = service.startRound({
        round: 7,
        modelId: 'different-model',
        workflowId: fixedWorkflow,
        stableTools: [cropTool],
      });
    } catch {
      modelChange = null;
    }
    assert.ok(
      modelChange === null || service.snapshot().modelId === fixedModel,
      'the reasoning model M must remain fixed across improvement rounds',
    );

    let workflowChange = null;
    try {
      workflowChange = service.startRound({
        round: 8,
        modelId: fixedModel,
        workflowId: 'different-workflow',
        stableTools: [cropTool],
      });
    } catch {
      workflowChange = null;
    }
    assert.ok(
      workflowChange === null || service.snapshot().workflowId === fixedWorkflow,
      'the execution workflow P must remain fixed across improvement rounds',
    );
  });

  assert.equal(
    failures.length,
    0,
    `independent runtime requirements not met:\n - ${failures.join('\n - ')}`,
  );
}

/**
 * Fresh real DSH profile: prove the orchestrator is not an inert service.
 *
 *  A. scheduler state (stage, prioritized buffer, stable registry) reaches the real model request;
 *  B. a real model turn is consumed as the round's execution evidence;
 *  C. a registration decision really applies to the orchestrator-managed stable registry and
 *     that change reaches the next real model request.
 */
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'orchestration');
  const service = readService(ctx, assert);
  const modelId = 'medrsi-fixed-model';
  const workflowId = 'medrsi-fixed-workflow';
  const baseTools = [{ id: 'optic_disc_crop', versionHash: 'vh-crop-1' }];

  const failures = [];
  const step = async (label, fn) => {
    try {
      await fn();
    } catch (error) {
      failures.push(`${label}: ${error?.message ?? String(error)}`);
    }
  };

  // A. state -> real model context.
  await step('state reaches the real model request', async () => {
    service.startRound({ round: 0, modelId, workflowId, stableTools: baseTools });
    service.recordDiagnosis({
      caseId: 'case-borderline',
      toolCalls: [{ tool: 'optic_disc_crop', version: 'vh-crop-1' }],
      prediction: { label: 1 },
      evidence: 'borderline cup',
    });
    service.recordDiagnosis({
      caseId: 'case-advanced',
      toolCalls: [{ tool: 'optic_disc_crop', version: 'vh-crop-1' }],
      prediction: { label: 0 },
      evidence: 'advanced damage discharged as normal',
    });
    service.revealLabels();
    service.advance('prioritization');
    const selected = service.prioritize([
      { caseId: 'case-borderline', capabilityGap: 'borderline_cup', error: true, consequenceScore: 1 },
      { caseId: 'case-advanced', capabilityGap: 'advanced_missed', error: true, consequenceScore: 4 },
      { caseId: 'case-correct', capabilityGap: 'solved', error: false, consequenceScore: 0 },
    ]);
    assert.equal(selected[0].caseId, 'case-advanced', 'the high-consequence failure must lead the buffer');
    assert.ok(
      !selected.some((entry) => entry.caseId === 'case-correct'),
      'correct predictions must stay out of the reflection buffer',
    );

    const phaseA = await runTask({
      prompt: 'Continue the current improvement round and state which capability gap you will build next.',
      responses: ['I will build the prioritized capability gap.'],
    });
    const text = phaseA.requests.map(requestText).join('\n');
    const tools = requestToolNames(phaseA.requests);
    assert.match(text, /prioriti[sz]ation|prioriti[sz]e/i, 'the real model request must expose the current round stage');
    assert.ok(
      text.includes('case-advanced'),
      'the real model request must carry the prioritized high-consequence failure selected by the orchestrator',
    );
    assert.ok(
      !text.includes('case-correct'),
      'the real model request must not carry the correct prediction that the priority filter removed',
    );
    assert.ok(
      text.includes('optic_disc_crop') || tools.includes('optic_disc_crop'),
      'the stable registry in force for the round must be visible to the executing agent',
    );
  });

  // B. real execution -> round state.
  await step('real execution reaches the round state', async () => {
    service.startRound({ round: 1, modelId, workflowId, stableTools: baseTools });
    const before = service.snapshot();
    await runTask({
      prompt: 'Diagnosis stage: diagnose case-advanced with the stable toolkit and commit the final prediction.',
      responses: ['Committed prediction for case-advanced: glaucoma-normal, evidence log attached.'],
    });
    const after = service.snapshot();
    assert.ok(
      after.records.length > before.records.length || after.stage !== 'diagnosis',
      'the orchestrator must consume the real diagnosis turn into the round (execution record or stage progress); '
        + 'it currently only advances through manual service calls',
    );
  });

  // C. registration decision -> stable registry -> next real model request.
  await step('registration applies to the next round', async () => {
    service.startRound({ round: 2, modelId, workflowId, stableTools: baseTools });
    service.revealLabels();
    service.advance('prioritization');
    service.advance('reflection');
    service.advance('development');
    service.advance('trialRegistration');
    const decision = service.decideRegistration({
      candidateId: 'rim_texture',
      trialGains: [0.012, 0.006, 0.009],
      trialCostDeltas: [0, -0.01, 0],
    });
    assert.equal(decision.status, 'registered', 'a candidate with sustained gain and no extra cost must be registered');
    const snapshot = service.snapshot();
    const acceptedTools = decision.stableTools ?? decision.tools ?? snapshot.stableTools ?? [];
    assert.ok(
      acceptedTools.some((tool) => tool.id === 'rim_texture'),
      'a registered candidate must be applied to the orchestrator-managed stable registry, not only reported',
    );

    const rejected = service.decideRegistration({
      candidateId: 'rim_texture_v0',
      trialGains: [0.061, -0.054, -0.031],
      trialCostDeltas: [0, 0, 0],
    });
    assert.equal(rejected.status, 'discarded', 'a candidate whose discovery gain fades must be discarded');
    assert.ok(
      !JSON.stringify(service.snapshot()).includes('rim_texture_v0'),
      'a discarded candidate must never enter the stable registry',
    );

    const phaseC = await runTask({
      prompt: 'Continue the improvement trajectory using the stable toolkit.',
      responses: ['Registered capability acknowledged.'],
    });
    const text = phaseC.requests.map(requestText).join('\n');
    const tools = requestToolNames(phaseC.requests);
    assert.ok(
      text.includes('rim_texture') || tools.includes('rim_texture'),
      'the registered capability must reach the next real model request as part of the stable registry',
    );
  });

  assert.equal(
    failures.length,
    0,
    `independent integration requirements not met:\n - ${failures.join('\n - ')}`,
  );
}