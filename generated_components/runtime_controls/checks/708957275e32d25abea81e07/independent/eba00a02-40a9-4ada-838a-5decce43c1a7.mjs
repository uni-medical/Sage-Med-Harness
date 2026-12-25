export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = typeof ctx.reflect?.get === 'function'
    ? ctx.reflect.get('arcConflictMemory')
    : undefined;
  assert.ok(service && typeof service.processQuery === 'function', 'arcConflictMemory service must be mounted');

  const tag = globalThis.crypto.randomUUID();
  const zoneConflict = `zone-conflict-${tag}`;
  const zoneConsensus = `zone-consensus-${tag}`;
  const hitConflict = `hit-conflict-${tag}`;
  const hitConsensus = `hit-consensus-${tag}`;

  const sourceLeft = `source-left-${tag}`;
  const sourceRight = `source-right-${tag}`;
  const sourceOne = `source-one-${tag}`;
  const sourceTwo = `source-two-${tag}`;

  const plainConflictId = `plain-conflict-${tag}`;
  const annotatedConflictId = `annotated-conflict-${tag}`;
  const annotatedConsensusId = `annotated-consensus-${tag}`;
  const plainConsensusId = `plain-consensus-${tag}`;
  const annotatedNoTriggerId = `annotated-no-trigger-${tag}`;
  const plainNoTriggerId = `plain-no-trigger-${tag}`;
  const annotatedUnresolvedId = `annotated-unresolved-${tag}`;
  const plainUnresolvedId = `plain-unresolved-${tag}`;

  const divergentRegistry = {
    [sourceLeft]: { stance: 'left stance', direction: 'left-direction' },
    [sourceRight]: { stance: 'right stance', direction: 'right-direction' }
  };
  const consensusRegistry = {
    [sourceOne]: { stance: 'one stance', direction: 'shared-direction' },
    [sourceTwo]: { stance: 'two stance', direction: 'shared-direction' }
  };

  try {
    service.clear();
    const initialText = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(!initialText.includes(zoneConflict), 'fresh prompt must not contain the conflict probe zone');

    const conflictPlan = service.processQuery({
      query: `   ${hitConflict.toUpperCase()}   appears   `,
      chunks: [
        { id: plainConflictId, sourceId: sourceRight, conflictAnnotation: false, baseScore: 2.0 },
        { id: annotatedConflictId, sourceId: sourceLeft, conflictAnnotation: true, baseScore: 2.0 }
      ],
      triggerPhrases: { [zoneConflict]: [hitConflict] },
      confictRegistry: divergentRegistry,
      conflictRegistry: divergentRegistry
    });

    assert.equal(conflictPlan.status, 'conflict');
    assert.deepEqual(conflictPlan.triggeredZones, [zoneConflict]);
    assert.equal(conflictPlan.adjustedEvidence.length, 2);
    assert.equal(conflictPlan.adjustedEvidence[0].id, annotatedConflictId);
    assert.ok(conflictPlan.adjustedEvidence[0].adjustedScore > 2.0, 'conflict-annotated chunk must receive a positive bonus');
    assert.equal(conflictPlan.adjustedEvidence[1].adjustedScore, 2.0);
    assert.ok(conflictPlan.note.includes(zoneConflict), 'conflict declaration note must identify the triggered zone');
    assert.ok(conflictPlan.note.includes('dual-attribution'), 'conflict declaration note must require dual-attribution');
    assert.ok(conflictPlan.note.includes(sourceLeft) && conflictPlan.note.includes(sourceRight), 'conflict declaration note must identify both source sides');
    assert.equal(conflictPlan.sourceDirections[sourceLeft], 'left-direction');
    assert.equal(conflictPlan.sourceDirections[sourceRight], 'right-direction');

    const conflictPrompt = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(conflictPrompt.includes(zoneConflict), 'systemPrompt must inject the conflict declaration for the active zone');
    assert.ok(conflictPrompt.includes('dual-attribution'), 'systemPrompt conflict declaration must require dual-attribution');

    const consensusPlan = service.processQuery({
      query: `${hitConsensus} appears`,
      chunks: [
        { id: annotatedConsensusId, sourceId: sourceOne, conflictAnnotation: true, baseScore: 2.0 },
        { id: plainConsensusId, sourceId: sourceTwo, conflictAnnotation: false, baseScore: 2.0 }
      ],
      triggerPhrases: { [zoneConsensus]: [hitConsensus] },
      confictRegistry: consensusRegistry,
      conflictRegistry: consensusRegistry
    });

    assert.equal(consensusPlan.status, 'consensus');
    assert.deepEqual(consensusPlan.triggeredZones, [zoneConsensus]);
    assert.equal(consensusPlan.adjustedEvidence[0].id, annotatedConsensusId);
    assert.equal(consensusPlan.adjustedEvidence[0].adjustedScore, 2.0);
    assert.equal(consensusPlan.adjustedEvidence[1].adjustedScore, 2.0);
    assert.ok(consensusPlan.note.includes(zoneConsensus), 'consensus note must identify the triggered zone');
    assert.ok(consensusPlan.note.includes('Consensus note'), 'consensus note must be present when all registered sources agree');

    const consensusPrompt = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(consensusPrompt.includes(zoneConsensus), 'systemPrompt must inject the consensus note for the active zone');

    const noTriggerPlan = service.processQuery({
      query: `unrelated topic ${tag}`,
      chunks: [
        { id: annotatedNoTriggerId, sourceId: sourceLeft, conflictAnnotation: true, baseScore: 2.0 },
        { id: plainNoTriggerId, sourceId: sourceRight, conflictAnnotation: false, baseScore: 2.0 }
      ],
      triggerPhrases: { [zoneConflict]: [hitConflict] },
      confictRegistry: divergentRegistry,
      conflictRegistry: divergentRegistry
    });

    assert.equal(noTriggerPlan.status, 'no-trigger');
    assert.deepEqual(noTriggerPlan.triggeredZones, []);
    assert.equal(noTriggerPlan.note, '');
    assert.equal(noTriggerPlan.adjustedEvidence[0].id, plainNoTriggerId);
    assert.ok(noTriggerPlan.adjustedEvidence[1].adjustedScore < 2.0, 'conflict-annotated chunk must be penalised when no conflict zone triggers');
    assert.equal(noTriggerPlan.adjustedEvidence[0].adjustedScore, 2.0);

    const noTriggerPrompt = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(!noTriggerPrompt.includes(zoneConflict), 'non-triggered query must not keep a conflict declaration in systemPrompt');

    const unregisteredRegistry = {
      [sourceLeft]: { direction: 'left-direction' }
    };
    const unregisteredPlan = service.processQuery({
      query: `${hitConflict} appears`,
      chunks: [
        { id: annotatedUnresolvedId, sourceId: `unregistered-a-${tag}`, conflictAnnotation: true, baseScore: 2.0 },
        { id: plainUnresolvedId, sourceId: `unregistered-b-${tag}`, conflictAnnotation: false, baseScore: 2.0 }
      ],
      triggerPhrases: { [zoneConflict]: [hitConflict] },
      confictRegistry: unregisteredRegistry,
      conflictRegistry: unregisteredRegistry
    });

    assert.equal(unregisteredPlan.status, 'unresolved');
    assert.deepEqual(unregisteredPlan.triggeredZones, [zoneConflict]);
    assert.equal(unregisteredPlan.note, '');
    assert.equal(unregisteredPlan.adjustedEvidence[0].id, annotatedUnresolvedId);
    assert.equal(unregisteredPlan.adjustedEvidence[0].adjustedScore, 2.0);
    assert.equal(unregisteredPlan.adjustedEvidence[1].adjustedScore, 2.0);

    const unregisteredPrompt = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(!unregisteredPrompt.includes(zoneConflict), 'unregistered sources must not produce a conflict declaration');

    let invalidQueryRejected = false;
    try {
      service.processQuery({
        query: 12345,
        chunks: [],
        triggerPhrases: {},
        confictRegistry: {},
        conflictRegistry: {}
      });
    } catch (error) {
      invalidQueryRejected = error instanceof TypeError;
    }
    assert.ok(invalidQueryRejected, 'non-string query must be rejected with TypeError');
  } finally {
    service.clear();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = typeof ctx.reflect?.get === 'function'
    ? ctx.reflect.get('arcConflictMemory')
    : undefined;
  assert.ok(service && typeof service.processQuery === 'function', 'arcConflictMemory service must be mounted');
  assert.ok(typeof runTask === 'function', 'runTask must be available');

  const tag = globalThis.crypto.randomUUID();
  const zone = `integration-zone-${tag}`;
  const hitPhrase = `integration-hit-${tag}`;
  const sourceA = `integration-source-a-${tag}`;
  const sourceB = `integration-source-b-${tag}`;
  const annotatedId = `integration-annotated-${tag}`;
  const plainId = `integration-plain-${tag}`;

  const registry = {
    [sourceA]: { stance: 'a-stance', direction: 'left-direction' },
    [sourceB]: { stance: 'b-stance', direction: 'right-direction' }
  };

  let beforeInvoked = false;
  let planStatus = null;
  let scopeUsed;

  try {
    service.clear();
    const result = await runTask({
      prompt: `Integration probe ${tag}: reply with a short confirmation.`,
      responses: ['Confirmed.'],
      before: async (agent) => {
        beforeInvoked = true;
        const agentSessionId = agent?.session?.id ?? agent?.sessionId ?? agent?.id;
        scopeUsed = agentSessionId;
        const input = {
          query: `  ${hitPhrase.toUpperCase()}  appears`,
          chunks: [
            { id: plainId, sourceId: sourceB, conflictAnnotation: false, baseScore: 2.0 },
            { id: annotatedId, sourceId: sourceA, conflictAnnotation: true, baseScore: 2.0 }
          ],
          triggerPhrases: { [zone]: [hitPhrase] },
          confictRegistry: registry,
          conflictRegistry: registry,
          agent: agent
        };
        if (agent?.session) input.session = agent.session;
        if (agentSessionId) {
          input.scope = agentSessionId;
          input.scope = agentSessionId;
          input.scope = agentSessionId;
        }
        const plan = service.processQuery(input);
        planStatus = plan.status;
      }
    });

    assert.ok(beforeInvoked, 'integration before hook must execute');
    assert.equal(planStatus, 'conflict');
    assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, 'real agent turn must issue at least one request');
    const promptText = collectPromptText(result.requests[0].messages);
    assert.ok(promptText.includes(zone), 'real agent request messages must include the injected conflict zone');
    assert.ok(promptText.includes('dual-attribution'), 'real agent request messages must include the dual-attribution requirement');
    if (scopeUsed) {
      const stored = service.getPlan(scopeUsed);
      assert.ok(stored && stored.status === 'conflict', 'service must retain the conflict plan for the session scope');
    }
  } finally {
    service.clear();
  }
}

function collectPromptText(value) {
  const parts = [];
  const seen = new Set();
  function visit(node) {
    if (typeof node === 'string') {
      parts.push(node);
      return;
    }
    if (node === null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    for (const key of Object.keys(node)) visit(node[key]);
  }
  visit(value);
  return parts.join('\n');
}
