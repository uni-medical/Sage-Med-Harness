// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWorkingMemory,
  evaluateResultStage,
  readObligation,
  recordResultStage,
  recordToolName,
  renderUnresolvedContext,
  sectionName,
  sessionKeyOf
} from './index.mjs';

test('positive', () => {
  const memory = createWorkingMemory();
  const result = recordResultStage(memory, 'session-positive', {
    oblegationId: 'task-positive',
    stage: 'result',
    outcomeConfirmation: 'absent',
    owner: 'owner-positive',
    deadline: '2030-01-01T00:00:00Z'
  });
  assert.equal(result.ok, true);
  assert.equal(result.applied, true);
  assert.equal(result.retained, true);
  assert.equal(result.taskClosed, false);
  const record = readObligation(memory, 'session-positive', 'task-positive');
  assert.ok(record);
  assert.equal(record.owner, 'owner-positive');
  assert.equal(record.deadline, '2030-01-01T00:00:00Z');
  const text = renderUnresolvedContext(memory, 'session-positive');
  assert.ok(text.includes('task-positive'));
  assert.ok(text.includes('owner-positive'));
  assert.ok(text.includes('2030-01-01T00:00:00Z'));
});

test('negative', () => {
  const memory = createWorkingMemory();
  const result = recordResultStage(memory, 'session-negative', {
    oblegationId: 'task-negative',
    stage: 'result',
    outcomeConfirmation: 'present',
    owner: 'owner-negative',
    deadline: '2030-01-02T00:00:00Z'
  });
  assert.equal(result.ok, true);
  assert.equal(result.applied, true);
  assert.equal(result.retained, false);
  assert.equal(result.taskClosed, true);
  assert.equal(readObligation(memory, 'session-negative', 'task-negative'), null);
  assert.equal(renderUnresolvedContext(memory, 'session-negative'), '');
});

test('retains-existing-owner-and-deadline', () => {
  const memory = createWorkingMemory();
  recordResultStage(memory, 'session-retain', {
    oblegationId: 'task-retain',
    stage: 'result',
    outcomeConfirmation: 'absent',
    owner: 'owner-original',
    deadline: '2030-02-01T00:00:00Z'
  });
  const again = recordResultStage(memory, 'session-retain', {
    oblegationId: 'task-retain',
    stage: 'result',
    outcomeConfirmation: 'absent',
    owner: 'owner-unaccepted-change',
    deadline: '2099-02-01T00:00:00Z'
  });
  assert.equal(again.ok, true);
  assert.equal(again.retained, true);
  assert.equal(again.taskClosed, false);
  assert.equal(again.oblegation.owner, 'owner-original');
  assert.equal(again.oblegation.deadline, '2030-02-01T00:00:00Z');
});

test('accepted-transfer-retains-obligation', () => {
  const memory = createWorkingMemory();
  recordResultStage(memory, 'session-transfer', {
    oblegationId: 'task-transfer',
    stage: 'result',
    outcomeConfirmation: 'absent',
    owner: 'owner-sender',
    deadline: '2030-03-01T00:00:00Z'
  });
  const transferred = recordResultStage(memory, 'session-transfer', {
    oblegationId: 'task-transfer',
    stage: 'result',
    outcomeConfirmation: 'absent',
    acceptedTransferTo: 'owner-receiver',
    deadline: '2030-03-02T00:00:00Z'
  });
  assert.equal(transferred.ok, true);
  assert.equal(transferred.retained, true);
  assert.equal(transferred.taskClosed, false);
  assert.equal(transferred.oblegation.owner, 'owner-receiver');
  assert.equal(transferred.oblegation.deadline, '2030-03-02T00:00:00Z');
  const text = renderUnresolvedContext(memory, 'session-transfer');
  assert.ok(text.includes('owner-receiver'));
  assert.equal(text.includes('owner-sender'), false);
});

test('documented-stopping-condition-closes', () => {
  const memory = createWorkingMemory();
  recordResultStage(memory, 'session-stop', {
    oblegationId: 'task-stop',
    stage: 'result',
    outcomeConfirmation: 'absent',
    owner: 'owner-stop',
    deadline: '2030-04-01T00:00:00Z'
  });
  const stopped = recordResultStage(memory, 'session-stop', {
    oblegationId: 'task-stop',
    stage: 'result',
    outcomeConfirmation: 'absent',
    documentedStoppingCondition: 'documented-stop-001'
  });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.applied, true);
  assert.equal(stopped.retained, false);
  assert.equal(stopped.taskClosed, true);
  assert.equal(readObligation(memory, 'session-stop', 'task-stop'), null);
  assert.equal(renderUnresolvedContext(memory, 'session-stop'), '');
});

test('non-result-stage-does-not-retain', () => {
  const memory = createWorkingMemory();
  const result = recordResultStage(memory, 'session-stage', {
    oblegationId: 'task-stage',
    stage: 'observation',
    outcomeConfirmation: 'absent',
    owner: 'owner-stage',
    deadline: '2030-05-01T00:00:00Z'
  });
  assert.equal(result.ok, true);
  assert.equal(result.applied, false);
  assert.equal(result.retained, false);
  assert.equal(readObligation(memory, 'session-stage', 'task-stage'), null);
  assert.equal(renderUnresolvedContext(memory, 'session-stage'), '');
});

test('missing-owner-or-deadline-rejected', () => {
  const memory = createWorkingMemory();
  const result = recordResultStage(memory, 'session-missing', {
    oblegationId: 'task-missing',
    stage: 'result',
    outcomeConfirmation: 'absent',
    deadline: '2030-06-01T00:00:00Z'
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'missing_required_fields');
  assert.ok(result.missing.includes('owner'));
  assert.equal(result.retained, false);
  assert.equal(readObligation(memory, 'session-missing', 'task-missing'), null);
  assert.equal(renderUnresolvedContext(memory, 'session-missing'), '');
});

test('invalid-outcome-confirmation-rejected', () => {
  const decision = evaluateResultStage(null, {
    oblegationId: 'task-invalid',
    stage: 'result',
    outcomeConfirmation: 'unknown'
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.error, 'invalid_outcome_confirmation');
  assert.equal(decision.next, null);
});

test('session-isolation', () => {
  const memory = createWorkingMemory();
  recordResultStage(memory, 'session-one', {
    oblegationId: 'shared-task-id',
    stage: 'result',
    outcomeConfirmation: 'absent',
    owner: 'owner-one',
    deadline: '2030-07-01T00:00:00Z'
  });
  recordResultStage(memory, 'session-two', {
    oblegationId: 'shared-task-id',
    stage: 'result',
    outcomeConfirmation: 'absent',
    owner: 'owner-two',
    deadline: '2030-07-02T00:00:00Z'
  });
  const textOne = renderUnresolvedContext(memory, 'session-one');
  const textTwo = renderUnresolvedContext(memory, 'session-two');
  assert.ok(textOne.includes('owner-one'));
  assert.equal(textOne.includes('owner-two'), false);
  assert.ok(textTwo.includes('owner-two'));
  assert.equal(textTwo.includes('owner-one'), false);
  recordResultStage(memory, 'session-one', {
    oblegationId: 'shared-task-id',
    stage: 'result',
    outcomeConfirmation: 'present'
  });
  assert.equal(readObligation(memory, 'session-one', 'shared-task-id'), null);
  assert.equal(readObligation(memory, 'session-two', 'shared-task-id').owner, 'owner-two');
  assert.equal(renderUnresolvedContext(memory, 'session-one'), '');
  assert.ok(renderUnresolvedContext(memory, 'session-two').includes('owner-two'));
});

test('session-key-extraction', () => {
  assert.equal(sessionKeyOf({ agent: { session: { id: 'session-from-agent' } } }), 'session-from-agent');
  assert.equal(sessionKeyOf({ sessionId: 'session-direct' }), 'session-direct');
});

function sectionTextOf(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (typeof value.body === 'string') return value.body;
  }
  return null;
}

function findSectionText(node, targetName, depth = 0) {
  if (!node || depth > 4) return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      if (item && typeof item === 'object' && item.name === targetName) {
        const text = sectionTextOf(item);
        if (text !== null) return text;
      }
      const found = findSectionText(item, targetName, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }
  if (node instanceof Map) {
    for (const [key, value] of node.entries()) {
      if (key === targetName) {
        const text = sectionTextOf(value);
        if (text !== null) return text;
      }
      const found = findSectionText(value, targetName, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }
  if (typeof node !== 'object') return null;
  if (node.name === targetName) {
    const text = sectionTextOf(node);
    if (text !== null) return text;
  }
  const keys = Object.keys(node);
  if (keys.includes(targetName)) {
    const text = sectionTextOf(node[targetName]);
    if (text !== null) return text;
  }
  for (const key of keys) {
    const found = findSectionText(node[key], targetName, depth + 1);
    if (found !== null) return found;
  }
  return null;
}

export async function runtimeCheck(ctx, assert) {
  const runId = `rt-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const activeId = `${runId}-active`;
  const completedId = `${runId}-completed`;
  const activeOwner = `${runId}-owner`;
  const activeDeadline = '2030-03-04T05:06:07Z';
  const completedDeadline = '2030-03-05T05:06:07Z';

  const callTool = async (callId, args) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: recordToolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, `missing tool result for ${callId}`);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  try {
    const retained = await callTool(`${runId}-call-1`, {
      oblegationId: activeId,
      stage: 'result',
      outcomeConfirmation: 'absent',
      owner: activeOwner,
      deadline: activeDeadline
    });
    assert.equal(retained.ok, true);
    assert.equal(retained.applied, true);
    assert.equal(retained.retained, true);
    assert.equal(retained.taskClosed, false);

    const assembledAfterRetain = await ctx.systemPrompt.assemble({});
    const textAfterRetain = findSectionText(assembledAfterRetain, sectionName);
    assert.equal(typeof textAfterRetain, 'string', 'preserve-unresolved-task section was not assembled');
    assert.ok(textAfterRetain.includes(activeId));
    assert.ok(textAfterRetain.includes(activeOwner));
    assert.ok(textAfterRetain.includes(activeDeadline));

    const completed = await callTool(`${runId}-call-2`, {
      oblegationId: completedId,
      stage: 'result',
      outcomeConfirmation: 'present',
      owner: `${runId}-completed-owner`,
      deadline: completedDeadline
    });
    assert.equal(completed.ok, true);
    assert.equal(completed.retained, false);
    assert.equal(completed.taskClosed, true);
    const assembledAfterComplete = await ctx.systemPrompt.assemble({});
    const textAfterComplete = findSectionText(assembledAfterComplete, sectionName);
    assert.equal(typeof textAfterComplete, 'string');
    assert.equal(textAfterComplete.includes(completedId), false);
    assert.ok(textAfterComplete.includes(activeId));

    const stopped = await callTool(`${runId}-call-3`, {
      oblegationId: activeId,
      stage: 'result',
      outcomeConfirmation: 'absent',
      documentedStoppingCondition: 'runtime-check-documented-stop'
    });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.retained, false);
    assert.equal(stopped.taskClosed, true);
    const assembledAfterStop = await ctx.systemPrompt.assemble({});
    const textAfterStop = findSectionText(assembledAfterStop, sectionName);
    assert.equal(typeof textAfterStop, 'string');
    assert.equal(textAfterStop.includes(activeId), false);
  } finally {
    try {
      await callTool(`${runId}-cleanup`, {
        oblegationId: activeId,
        stage: 'result',
        outcomeConfirmation: 'absent',
        documentedStoppingCondition: 'runtime-check-cleanup'
      });
    } catch {}
  }
}
