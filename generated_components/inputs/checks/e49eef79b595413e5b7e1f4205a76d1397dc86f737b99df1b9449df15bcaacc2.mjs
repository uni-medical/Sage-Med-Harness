const GATE_TOOL = 'critic-gate-loop';

function unwrap(raw) {
  if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

function toolCallEntries(result, toolName) {
  if (!result || !Array.isArray(result.events)) return [];
  return result.events.filter((event) => event && event.type === 'tool/call' && event.data && event.data.name === toolName);
}

function toolResultFor(assert, result, call) {
  assert.ok(call && call.data && call.data.callId, 'tool call is missing callId');
  const response = result.events.find((event) => event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId);
  assert.ok(response, 'missing tool result for callId ' + call.data.callId);
  return response.data.message;
}

function successPayload(assert, result, call) {
  const message = toolResultFor(assert, result, call);
  assert.notEqual(message.isError, true, 'unexpected tool error for ' + call.data.callId);
  return unwrap(message.content);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const seed = globalThis.crypto.randomUUID();
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(definitions.some((entry) => entry && entry.name === GATE_TOOL), GATE_TOOL + ' must be registered');

  async function callTool(input) {
    const callId = 'critic-gate-loop-runtime-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: GATE_TOOL,
        arguments: JSON.stringify(input)
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool execution must return a results array');
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'missing tool result for ' + callId);
    return hit.result;
  }

  async function callOk(input) {
    const item = await callTool(input);
    const errorMessage = item && item.error && item.error.message ? item.error.message : 'tool returned an error';
    assert.equal(item.isError, false, errorMessage);
    return item.value;
  }

  const positiveProposalId = 'runtime-loop-proposal-' + seed;
  const positiveIteration = 'runtime-loop-iteration-' + seed;
  let value = await callOk({
    operation: 'propose',
    proposalId: positiveProposalId,
    iterationId: positiveIteration,
    proposal: { tag: 'original' }
  });
  assert.equal(value.ok, true);
  assert.equal(value.outcome, 'pending-review');
  assert.equal(value.revision, 1);
  assert.equal(value.proposalId, positiveProposalId);
  assert.equal(value.iterationId, positiveIteration);

  value = await callOk({
    operation: 'requestExecution',
    proposalId: positiveProposalId,
    iterationId: positiveIteration,
    revision: 1
  });
  assert.equal(value.allowed, false);
  assert.equal(value.outcome, 'blocked');
  assert.equal(value.code, 'AWAITING_REVIEW');

  const rejectReason = 'target coverage below directive';
  value = await callOk({
    operation: 'decision',
    proposalId: positiveProposalId,
    iterationId: positiveIteration,
    revision: 1,
    decision: 'reject',
    reason: rejectReason
  });
  assert.equal(value.ok, true);
  assert.equal(value.outcome, 'returned');
  assert.equal(value.revisionRequired, true);
  assert.equal(value.revision, 1);
  assert.equal(value.returnedProposal.reason, rejectReason);
  assert.equal(value.returnedProposal.proposal.tag, 'original');

  value = await callOk({
    operation: 'requestExecution',
    proposalId: positiveProposalId,
    iterationId: positiveIteration,
    revision: 1
  });
  assert.equal(value.allowed, false);
  assert.equal(value.code, 'AWAITING_REVISION');
  assert.equal(value.reason, rejectReason);
  assert.equal(value.revisionRequired, true);

  value = await callOk({
    operation: 'revise',
    proposalId: positiveProposalId,
    iterationId: positiveIteration,
    revision: 1,
    proposal: { tag: 'revised' }
  });
  assert.equal(value.ok, true);
  assert.equal(value.outcome, 'pending-review');
  assert.equal(value.revision, 2);
  assert.equal(value.returnedFrom, 1);

  value = await callOk({
    operation: 'requestExecution',
    proposalId: positiveProposalId,
    iterationId: positiveIteration,
    revision: 2
  });
  assert.equal(value.allowed, false);
  assert.equal(value.code, 'AWAITING_REVIEW');

  value = await callOk({
    operation: 'decision',
    proposalId: positiveProposalId,
    iterationId: positiveIteration,
    revision: 1,
    decision: 'release'
  });
  assert.equal(value.ok, false);
  assert.equal(value.code, 'REVISION_MISMATCH');

  value = await callOk({
    operation: 'decision',
    proposalId: positiveProposalId,
    iterationId: positiveIteration,
    revision: 2,
    decision: 'release'
  });
  assert.equal(value.ok, true);
  assert.equal(value.outcome, 'released');
  assert.equal(value.allowed, true);
  assert.equal(value.releasedProposal.revision, 2);
  assert.equal(value.releasedProposal.proposal.tag, 'revised');

  value = await callOk({
    operation: 'requestExecution',
    proposalId: positiveProposalId,
    iterationId: positiveIteration,
    revision: 2
  });
  assert.equal(value.allowed, true);
  assert.equal(value.outcome, 'released');
  assert.equal(value.releasedProposal.proposal.tag, 'revised');
  assert.equal(value.releasedProposal.revision, 2);

  value = await callOk({
    operation: 'requestExecution',
    proposalId: positiveProposalId,
    iterationId: positiveIteration,
    revision: 1
  });
  assert.equal(value.allowed, false);
  assert.equal(value.code, 'REVISION_MISMATCH');

  const directProposalId = 'runtime-direct-proposal-' + seed;
  const directIteration = 'runtime-direct-iteration-' + seed;
  value = await callOk({
    operation: 'propose',
    proposalId: directProposalId,
    iterationId: directIteration,
    proposal: { tag: 'first-pass' }
  });
  assert.equal(value.outcome, 'pending-review');

  value = await callOk({
    operation: 'decision',
    proposalId: directProposalId,
    iterationId: directIteration,
    revision: 1,
    decision: 'release'
  });
  assert.equal(value.ok, true);
  assert.equal(value.outcome, 'released');
  assert.equal(value.allowed, true);
  assert.ok(value.revisionRequired === undefined, 'release must not require a revision');
  assert.ok(value.returnedProposal === undefined, 'release must not produce a returned proposal');

  value = await callOk({
    operation: 'requestExecution',
    proposalId: directProposalId,
    iterationId: directIteration,
    revision: 1
  });
  assert.equal(value.allowed, true);
  assert.equal(value.outcome, 'released');
  assert.equal(value.releasedProposal.proposal.tag, 'first-pass');
  assert.equal(value.releasedProposal.revision, 1);

  const invalidProposalId = 'runtime-invalid-proposal-' + seed;
  const invalidIteration = 'runtime-invalid-iteration-' + seed;
  value = await callOk({
    operation: 'propose',
    proposalId: invalidProposalId,
    iterationId: invalidIteration,
    proposal: { tag: 'no-reason' }
  });
  assert.equal(value.outcome, 'pending-review');

  const invalidDecision = await callTool({
    operation: 'decision',
    proposalId: invalidProposalId,
    iterationId: invalidIteration,
    revision: 1,
    decision: 'reject'
  });
  assert.equal(invalidDecision.isError, true, 'reject without reason must be a tool error');
  assert.ok(invalidDecision.error, 'reject without reason must include error detail');

  value = await callOk({
    operation: 'requestExecution',
    proposalId: invalidProposalId,
    iterationId: invalidIteration,
    revision: 1
  });
  assert.equal(value.allowed, false);
  assert.equal(value.code, 'AWAITING_REVIEW');

  value = await callOk({
    operation: 'decision',
    proposalId: invalidProposalId,
    iterationId: invalidIteration + '-other',
    revision: 1,
    decision: 'release'
  });
  assert.equal(value.ok, false);
  assert.equal(value.code, 'ITERATION_MISMATCH');

  value = await callOk({
    operation: 'requestExecution',
    proposalId: invalidProposalId,
    iterationId: invalidIteration + '-other',
    revision: 1
  });
  assert.equal(value.allowed, false);
  assert.equal(value.code, 'ITERATION_MISMATCH');

  value = await callOk({
    operation: 'requestExecution',
    proposalId: 'runtime-unknown-proposal-' + seed,
    iterationId: 'runtime-unknown-iteration-' + seed
  });
  assert.equal(value.ok, true);
  assert.equal(value.allowed, false);
  assert.equal(value.code, 'UNKNOWN_PROPOSAL');

  const loopProposalId = 'runtime-long-loop-proposal-' + seed;
  const loopIteration = 'runtime-long-loop-iteration-' + seed;
  value = await callOk({
    operation: 'propose',
    proposalId: loopProposalId,
    iterationId: loopIteration,
    proposal: { round: 1 }
  });
  assert.equal(value.outcome, 'pending-review');

  for (let index = 0; index < 25; index++) {
    const currentRevision = index + 1;
    value = await callOk({
      operation: 'decision',
      proposalId: loopProposalId,
      iterationId: loopIteration,
      revision: currentRevision,
      decision: 'reject',
      reason: 'round ' + currentRevision
    });
    assert.equal(value.outcome, 'returned');
    assert.equal(value.revision, currentRevision);

    value = await callOk({
      operation: 'revise',
      proposalId: loopProposalId,
      iterationId: loopIteration,
      revision: currentRevision,
      proposal: { round: currentRevision + 1 }
    });
    assert.equal(value.outcome, 'pending-review');
    assert.equal(value.revision, currentRevision + 1);
  }

  value = await callOk({
    operation: 'requestExecution',
    proposalId: loopProposalId,
    iterationId: loopIteration,
    revision: 26
  });
  assert.equal(value.allowed, false);
  assert.equal(value.code, 'AWAITING_REVIEW');

  value = await callOk({
    operation: 'decision',
    proposalId: loopProposalId,
    iterationId: loopIteration,
    revision: 26,
    decision: 'release'
  });
  assert.equal(value.outcome, 'released');
  assert.equal(value.allowed, true);

  value = await callOk({
    operation: 'requestExecution',
    proposalId: loopProposalId,
    iterationId: loopIteration,
    revision: 26
  });
  assert.equal(value.allowed, true);
  assert.equal(value.releasedProposal.revision, 26);
  assert.equal(value.releasedProposal.proposal.round, 26);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const seed = globalThis.crypto.randomUUID();

  const loopProposalId = 'integration-loop-proposal-' + seed;
  const loopIteration = 'integration-loop-iteration-' + seed;
  const rejectReason = 'normal tissue objective is not met';
  const loopResult = await runTask({
    prompt: 'Use the Critic gate tool to reject a planning proposal, revise it in the same iteration, and verify execution is blocked until the revision is released.',
    responses: [
      {
        tool: GATE_TOOL,
        arguments: {
          operation: 'propose',
          proposalId: loopProposalId,
          iterationId: loopIteration,
          proposal: { tag: 'initial' }
        }
      },
      {
        tool: GATE_TOOL,
        arguments: {
          operation: 'decision',
          proposalId: loopProposalId,
          iterationId: loopIteration,
          revision: 1,
          decision: 'reject',
          reason: rejectReason
        }
      },
      {
        tool: GATE_TOOL,
        arguments: {
          operation: 'requestExecution',
          proposalId: loopProposalId,
          iterationId: loopIteration,
          revision: 1
        }
      },
      {
        tool: GATE_TOOL,
        arguments: {
          operation: 'revise',
          proposalId: loopProposalId,
          iterationId: loopIteration,
          revision: 1,
          proposal: { tag: 'revised' }
        }
      },
      {
        tool: GATE_TOOL,
        arguments: {
          operation: 'requestExecution',
          proposalId: loopProposalId,
          iterationId: loopIteration,
          revision: 2
        }
      },
      {
        tool: GATE_TOOL,
        arguments: {
          operation: 'decision',
          proposalId: loopProposalId,
          iterationId: loopIteration,
          revision: 2,
          decision: 'release'
        }
      },
      {
        tool: GATE_TOOL,
        arguments: {
          operation: 'requestExecution',
          proposalId: loopProposalId,
          iterationId: loopIteration,
          revision: 2
        }
      },
      'Completed the Critic reject-revise-release loop.'
    ]
  });

  assert.ok(Array.isArray(loopResult.requests) && loopResult.requests.length >= 2, 'registered tool role must issue at least two model requests');
  const loopCalls = toolCallEntries(loopResult, GATE_TOOL);
  assert.equal(loopCalls.length, 7, 'expected seven Critic gate tool calls');
  assert.equal(JSON.parse(loopCalls[0].data.arguments).operation, 'propose');
  assert.equal(JSON.parse(loopCalls[1].data.arguments).operation, 'decision');
  assert.equal(JSON.parse(loopCalls[2].data.arguments).operation, 'requestExecution');
  assert.equal(JSON.parse(loopCalls[3].data.arguments).operation, 'revise');
  assert.equal(JSON.parse(loopCalls[4].data.arguments).operation, 'requestExecution');
  assert.equal(JSON.parse(loopCalls[5].data.arguments).operation, 'decision');
  assert.equal(JSON.parse(loopCalls[6].data.arguments).operation, 'requestExecution');

  const proposed = successPayload(assert, loopResult, loopCalls[0]);
  assert.equal(proposed.outcome, 'pending-review');
  assert.equal(proposed.revision, 1);

  const rejected = successPayload(assert, loopResult, loopCalls[1]);
  assert.equal(rejected.outcome, 'returned');
  assert.equal(rejected.revisionRequired, true);
  assert.equal(rejected.returnedProposal.reason, rejectReason);
  assert.equal(rejected.returnedProposal.proposal.tag, 'initial');

  const blockedBeforeRevision = successPayload(assert, loopResult, loopCalls[2]);
  assert.equal(blockedBeforeRevision.allowed, false);
  assert.equal(blockedBeforeRevision.code, 'AWAITING_REVISION');
  assert.equal(blockedBeforeRevision.reason, rejectReason);

  const revised = successPayload(assert, loopResult, loopCalls[3]);
  assert.equal(revised.outcome, 'pending-review');
  assert.equal(revised.revision, 2);

  const blockedBeforeRelease = successPayload(assert, loopResult, loopCalls[4]);
  assert.equal(blockedBeforeRelease.allowed, false);
  assert.equal(blockedBeforeRelease.code, 'AWAITING_REVIEW');

  const released = successPayload(assert, loopResult, loopCalls[5]);
  assert.equal(released.outcome, 'released');
  assert.equal(released.allowed, true);

  const executedAfterRelease = successPayload(assert, loopResult, loopCalls[6]);
  assert.equal(executedAfterRelease.allowed, true);
  assert.equal(executedAfterRelease.releasedProposal.proposal.tag, 'revised');
  assert.equal(executedAfterRelease.releasedProposal.revision, 2);

  const directProposalId = 'integration-direct-proposal-' + seed;
  const directIteration = 'integration-direct-iteration-' + seed;
  const directResult = await runTask({
    prompt: 'Use the Critic gate tool to release a planning proposal on its first pass and then request execution.',
    responses: [
      {
        tool: GATE_TOOL,
        arguments: {
          operation: 'propose',
          proposalId: directProposalId,
          iterationId: directIteration,
          proposal: { tag: 'first-pass' }
        }
      },
      {
        tool: GATE_TOOL,
        arguments: {
          operation: 'decision',
          proposalId: directProposalId,
          iterationId: directIteration,
          revision: 1,
          decision: 'release'
        }
      },
      {
        tool: GATE_TOOL,
        arguments: {
          operation: 'requestExecution',
          proposalId: directProposalId,
          iterationId: directIteration,
          revision: 1
        }
      },
      'Completed the Critic direct release path.'
    ]
  });

  assert.ok(Array.isArray(directResult.requests) && directResult.requests.length >= 2, 'direct release path must issue at least two model requests');
  const directCalls = toolCallEntries(directResult, GATE_TOOL);
  assert.equal(directCalls.length, 3, 'expected three direct release tool calls');

  const directProposed = successPayload(assert, directResult, directCalls[0]);
  assert.equal(directProposed.outcome, 'pending-review');

  const directReleased = successPayload(assert, directResult, directCalls[1]);
  assert.equal(directReleased.outcome, 'released');
  assert.equal(directReleased.allowed, true);
  assert.ok(directReleased.revisionRequired === undefined, 'direct release must not require revision');
  assert.ok(directReleased.returnedProposal === undefined, 'direct release must not return the proposal');

  const directExecuted = successPayload(assert, directResult, directCalls[2]);
  assert.equal(directExecuted.allowed, true);
  assert.equal(directExecuted.releasedProposal.proposal.tag, 'first-pass');
  assert.equal(directExecuted.releasedProposal.revision, 1);

  const invalidProposalId = 'integration-invalid-proposal-' + seed;
  const invalidIteration = 'integration-invalid-iteration-' + seed;
  const invalidResult = await runTask({
    prompt: 'Use the Critic gate tool to submit a rejection without a reason, then verify execution remains blocked.',
    responses: [
      {
        tool: GATE_TOOL,
        arguments: {
          operation: 'propose',
          proposalId: invalidProposalId,
          iterationId: invalidIteration,
          proposal: { tag: 'no-reason' }
        }
      },
      {
        tool: GATE_TOOL,
        arguments: {
          operation: 'decision',
          proposalId: invalidProposalId,
          iterationId: invalidIteration,
          revision: 1,
          decision: 'reject'
        }
      },
      {
        tool: GATE_TOOL,
        arguments: {
          operation: 'requestExecution',
          proposalId: invalidProposalId,
          iterationId: invalidIteration,
          revision: 1
        }
      },
      'Completed the Critic invalid rejection check.'
    ]
  });

  assert.ok(Array.isArray(invalidResult.requests) && invalidResult.requests.length >= 2, 'invalid rejection path must issue at least two model requests');
  const invalidCalls = toolCallEntries(invalidResult, GATE_TOOL);
  assert.equal(invalidCalls.length, 3, 'expected three invalid-path tool calls');

  const invalidProposed = successPayload(assert, invalidResult, invalidCalls[0]);
  assert.equal(invalidProposed.outcome, 'pending-review');

  const invalidMessage = toolResultFor(assert, invalidResult, invalidCalls[1]);
  assert.equal(invalidMessage.isError, true, 'reject without reason must be reported as a tool error');

  const stillBlocked = successPayload(assert, invalidResult, invalidCalls[2]);
  assert.equal(stillBlocked.allowed, false);
  assert.equal(stillBlocked.code, 'AWAITING_REVIEW');
}
