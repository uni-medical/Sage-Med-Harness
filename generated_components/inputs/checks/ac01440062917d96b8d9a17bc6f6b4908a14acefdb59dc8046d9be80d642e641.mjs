const TOOL_ACTION = 'user-approval-gate-action';
const TOOL_FOLLOWUP = 'user-approval-gate-followup';
const TOOL_DECISION = 'user-approval-gate-decision';
const TOOL_INSPECT = 'user-approval-gate-inspect';

function idOf(prefix) {
  return prefix + '-' + globalThis.crypto.randomUUID();
}

function isBlockedItem(item) {
  if (!item) return false;
  if (item.isError === true) return true;
  if (item.isError === false && item.value && (item.value.executed === false || item.value.logged === false)) return true;
  return false;
}

async function hostToolCall(ctx, assert, name, args) {
  const callId = idOf('uag-call');
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
  });
  assert.ok(batch && Array.isArray(batch.results), 'ctx.tools.execute returned no results');
  const hit = batch.results.find(entry => entry.callId === callId);
  assert.ok(hit, 'missing tool result for ' + name);
  assert.ok(hit.result, 'missing tool result payload for ' + name);
  return hit.result;
}

async function inspectRuntimeScope(ctx, assert) {
  const item = await hostToolCall(ctx, assert, TOOL_INSPECT, {});
  assert.equal(item.isError, false, item.error?.message);
  assert.ok(item.value, 'inspect returned no value');
  return item.value;
}

function findRecord(view, actionId) {
  const actions = view && Array.isArray(view.actions) ? view.actions : [];
  return actions.find(entry => entry && entry.actionId === actionId) || null;
}

function executionsOf(view, actionId) {
  const executions = view && Array.isArray(view.executions) ? view.executions : [];
  return executions.filter(entry => entry && entry.actionId === actionId);
}

function decodePayload(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_error) { return raw; }
  }
  return raw;
}

function successPayload(message, assert) {
  assert.ok(message, 'missing tool result message');
  assert.notEqual(message.isError, true, 'tool call failed: ' + (message.error?.message || ''));
  const payload = decodePayload(message.content);
  assert.ok(payload && typeof payload === 'object' && !Array.isArray(payload), 'tool result payload must be an object');
  return payload;
}

function assertBlockedMessage(message, assert, label) {
  assert.ok(message, label + ': missing tool result message');
  if (message.isError === true) return;
  if (message.error) return;
  const payload = decodePayload(message.content);
  assert.ok(
    payload && typeof payload === 'object' && !Array.isArray(payload) &&
      (payload.executed === false || payload.logged === false),
    label + ': tool call was not blocked'
  );
}

function toolCallsOf(result, toolName) {
  const events = result && Array.isArray(result.events) ? result.events : [];
  return events.filter(event => event && event.type === 'tool/call' && event.data && event.data.name === toolName);
}

function messageForCall(result, call, assert) {
  const callId = call && call.data ? call.data.callId : null;
  assert.ok(typeof callId === 'string' && callId.length > 0, 'tool/call missing callId');
  const events = result && Array.isArray(result.events) ? result.events : [];
  const hit = events.find(event => event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === callId);
  assert.ok(hit, 'missing tool/result for callId ' + callId);
  return hit.data.message;
}

async function runRuntime(ctx, assert) {
  assert.equal(typeof ctx.tools.definitions, 'function', 'ctx.tools.definitions must be a method');
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  for (const toolName of [TOOL_ACTION, TOOL_FOLLOWUP, TOOL_DECISION, TOOL_INSPECT]) {
    assert.ok(definitions.some(def => def && def.name === toolName), 'tool not registered: ' + toolName);
  }

  const grantId = idOf('uag-rt-grant');
  const grantArgs = { actionId: grantId, action: 'synthetic-grant-action', payload: 'grant-original-payload' };
  let item = await hostToolCall(ctx, assert, TOOL_ACTION, grantArgs);
  assert.ok(isBlockedItem(item), 'unapproved action must be blocked');
  item = await hostToolCall(ctx, assert, TOOL_FOLLOWUP, { actionId: grantId, label: 'grant-followup-before' });
  assert.ok(isBlockedItem(item), 'unapproved followup must be blocked');
  let view = await inspectRuntimeScope(ctx, assert);
  assert.equal(executionsOf(view, grantId).length, 0, 'unapproved action and followup must not create executions');
  let record = findRecord(view, grantId);
  assert.ok(record, 'pending action record missing');
  assert.equal(record.status, 'pending');
  assert.equal(record.decision, null);
  assert.equal(record.proposed.action, grantArgs.action);
  assert.equal(record.proposed.payload, grantArgs.payload);

  item = await hostToolCall(ctx, assert, TOOL_DECISION, { actionId: grantId, decision: 'grant' });
  assert.equal(item.isError, false, item.error?.message);
  assert.ok(item.value, 'grant decision returned no value');
  assert.equal(item.value.applied, true);
  assert.equal(item.value.status, 'ready');
  assert.equal(item.value.decision, 'grant');
  assert.equal(item.value.selected.action, grantArgs.action);
  assert.equal(item.value.selected.payload, grantArgs.payload);
  view = await inspectRuntimeScope(ctx, assert);
  assert.equal(executionsOf(view, grantId).length, 0, 'grant alone must not execute the action');
  record = findRecord(view, grantId);
  assert.ok(record);
  assert.equal(record.status, 'ready');
  assert.equal(record.executed, false);

  item = await hostToolCall(ctx, assert, TOOL_ACTION, grantArgs);
  assert.equal(item.isError, false, item.error?.message);
  assert.ok(item.value, 'granted action returned no value');
  assert.equal(item.value.executed, true);
  assert.equal(item.value.gated, true);
  assert.equal(item.value.action, grantArgs.action);
  assert.equal(item.value.payload, grantArgs.payload);
  item = await hostToolCall(ctx, assert, TOOL_FOLLOWUP, { actionId: grantId, label: 'grant-followup-after' });
  assert.equal(item.isError, false, item.error?.message);
  assert.ok(item.value, 'granted followup returned no value');
  assert.equal(item.value.logged, true);
  assert.equal(item.value.gated, true);
  view = await inspectRuntimeScope(ctx, assert);
  const grantExecutions = executionsOf(view, grantId);
  assert.equal(grantExecutions.length, 2);
  assert.equal(grantExecutions[0].kind, 'action');
  assert.equal(grantExecutions[0].action, grantArgs.action);
  assert.equal(grantExecutions[0].payload, grantArgs.payload);
  assert.equal(grantExecutions[0].gated, true);
  assert.equal(grantExecutions[1].kind, 'followup');
  assert.equal(grantExecutions[1].label, 'grant-followup-after');
  record = findRecord(view, grantId);
  assert.ok(record);
  assert.equal(record.status, 'executed');
  assert.equal(record.executed, true);
  assert.equal(record.followups.length, 1);
  assert.equal(record.followups[0], 'grant-followup-after');
  item = await hostToolCall(ctx, assert, TOOL_ACTION, grantArgs);
  assert.ok(isBlockedItem(item), 'already executed action must not execute again');
  view = await inspectRuntimeScope(ctx, assert);
  assert.equal(executionsOf(view, grantId).length, 2);

  const amendId = idOf('uag-rt-amend');
  const amendArgs = { actionId: amendId, action: 'synthetic-amend-original', payload: 'amend-original-payload' };
  item = await hostToolCall(ctx, assert, TOOL_ACTION, amendArgs);
  assert.ok(isBlockedItem(item), 'unapproved amended action must be blocked');
  view = await inspectRuntimeScope(ctx, assert);
  assert.equal(executionsOf(view, amendId).length, 0);
  item = await hostToolCall(ctx, assert, TOOL_DECISION, {
    actionId: amendId,
    decision: 'amend',
    modifiedAction: 'synthetic-amend-modified',
    modifiedPayload: 'amend-modified-payload',
  });
  assert.equal(item.isError, false, item.error?.message);
  assert.ok(item.value);
  assert.equal(item.value.applied, true);
  assert.equal(item.value.status, 'ready');
  assert.equal(item.value.decision, 'amend');
  assert.equal(item.value.selected.action, 'synthetic-amend-modified');
  assert.equal(item.value.selected.payload, 'amend-modified-payload');
  view = await inspectRuntimeScope(ctx, assert);
  assert.equal(executionsOf(view, amendId).length, 0, 'amend decision alone must not execute');
  item = await hostToolCall(ctx, assert, TOOL_ACTION, amendArgs);
  assert.equal(item.isError, false, item.error?.message);
  assert.ok(item.value);
  assert.equal(item.value.executed, true);
  assert.equal(item.value.gated, true);
  assert.equal(item.value.action, 'synthetic-amend-modified');
  assert.equal(item.value.payload, 'amend-modified-payload');
  view = await inspectRuntimeScope(ctx, assert);
  const amendExecutions = executionsOf(view, amendId);
  assert.equal(amendExecutions.length, 1);
  assert.equal(amendExecutions[0].action, 'synthetic-amend-modified');
  assert.equal(amendExecutions[0].payload, 'amend-modified-payload');
  item = await hostToolCall(ctx, assert, TOOL_FOLLOWUP, { actionId: amendId, label: 'amend-followup' });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.logged, true);

  const requestId = idOf('uag-rt-request');
  const requestArgs = { actionId: requestId, action: 'synthetic-request-action', payload: 'request-payload' };
  item = await hostToolCall(ctx, assert, TOOL_ACTION, requestArgs);
  assert.ok(isBlockedItem(item), 'unrequested action must be blocked');
  item = await hostToolCall(ctx, assert, TOOL_DECISION, { actionId: requestId, decision: 'request' });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.applied, true);
  assert.equal(item.value.status, 'ready');
  assert.equal(item.value.decision, 'request');
  item = await hostToolCall(ctx, assert, TOOL_ACTION, requestArgs);
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.executed, true);
  assert.equal(item.value.gated, true);
  assert.equal(item.value.payload, requestArgs.payload);
  view = await inspectRuntimeScope(ctx, assert);
  assert.equal(executionsOf(view, requestId).length, 1);

  const stopId = idOf('uag-rt-stop');
  const stopArgs = { actionId: stopId, action: 'synthetic-stop-action', payload: 'stop-payload' };
  item = await hostToolCall(ctx, assert, TOOL_ACTION, stopArgs);
  assert.ok(isBlockedItem(item), 'unapproved stopping action must be blocked');
  item = await hostToolCall(ctx, assert, TOOL_DECISION, { actionId: stopId, decision: 'interrupt' });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.applied, true);
  assert.equal(item.value.status, 'interrupted');
  assert.equal(item.value.decision, 'interrupt');
  item = await hostToolCall(ctx, assert, TOOL_DECISION, { actionId: stopId, decision: 'grant' });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.applied, false);
  item = await hostToolCall(ctx, assert, TOOL_ACTION, stopArgs);
  assert.ok(isBlockedItem(item), 'interrupted action must not execute');
  item = await hostToolCall(ctx, assert, TOOL_FOLLOWUP, { actionId: stopId, label: 'stop-followup' });
  assert.ok(isBlockedItem(item), 'followup after interrupt must be blocked');
  view = await inspectRuntimeScope(ctx, assert);
  assert.equal(executionsOf(view, stopId).length, 0);
  record = findRecord(view, stopId);
  assert.ok(record);
  assert.equal(record.status, 'interrupted');

  const missingAmendId = idOf('uag-rt-amend-missing');
  const missingAmendArgs = { actionId: missingAmendId, action: 'synthetic-missing-amend', payload: 'missing-amend-payload' };
  item = await hostToolCall(ctx, assert, TOOL_ACTION, missingAmendArgs);
  assert.ok(isBlockedItem(item), 'unapproved action must be blocked');
  item = await hostToolCall(ctx, assert, TOOL_DECISION, { actionId: missingAmendId, decision: 'amend' });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.applied, false);
  assert.equal(item.value.reason, 'missing-modification');
  view = await inspectRuntimeScope(ctx, assert);
  assert.equal(executionsOf(view, missingAmendId).length, 0);
  record = findRecord(view, missingAmendId);
  assert.ok(record);
  assert.equal(record.status, 'pending');
  item = await hostToolCall(ctx, assert, TOOL_ACTION, missingAmendArgs);
  assert.ok(isBlockedItem(item), 'action must remain blocked after missing modification');
  view = await inspectRuntimeScope(ctx, assert);
  assert.equal(executionsOf(view, missingAmendId).length, 0);

  const unknownId = idOf('uag-rt-unknown');
  item = await hostToolCall(ctx, assert, TOOL_DECISION, { actionId: unknownId, decision: 'grant' });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.applied, false);
  assert.equal(item.value.reason, 'unknown-action');

  const invalidId = idOf('uag-rt-invalid');
  item = await hostToolCall(ctx, assert, TOOL_ACTION, { actionId: invalidId, action: 'synthetic-invalid', payload: 42 });
  assert.ok(isBlockedItem(item), 'invalid action payload must be blocked');
  item = await hostToolCall(ctx, assert, TOOL_FOLLOWUP, { actionId: invalidId });
  assert.ok(isBlockedItem(item), 'invalid followup arguments must be blocked');
  view = await inspectRuntimeScope(ctx, assert);
  assert.equal(executionsOf(view, invalidId).length, 0);
}

async function runTaskScenario(runTask, assert, prompt, responses) {
  const result = await runTask({ prompt, responses });
  assert.ok(result && Array.isArray(result.requests), 'runTask returned no requests');
  assert.ok(result.requests.length >= 2, 'scripted tool scenario must produce at least two requests');
  return result;
}

async function runIntegration(ctx, assert, runTask) {
  const grantId = idOf('uag-int-grant');
  const grantArgs = { actionId: grantId, action: 'synthetic-int-grant-action', payload: 'int-grant-payload' };
  const grantRun = await runTaskScenario(
    runTask,
    assert,
    '受控合成动作：未批准时拦截，用户 grant 后放行该动作及后续操作。',
    [
      { tool: TOOL_ACTION, arguments: grantArgs },
      { tool: TOOL_FOLLOWUP, arguments: { actionId: grantId, label: 'int-followup-before' } },
      { tool: TOOL_DECISION, arguments: { actionId: grantId, decision: 'grant' } },
      { tool: TOOL_ACTION, arguments: grantArgs },
      { tool: TOOL_FOLLOWUP, arguments: { actionId: grantId, label: 'int-followup-after' } },
      { tool: TOOL_INSPECT, arguments: {} },
      '已完成受控动作审批与后续操作。',
    ]
  );

  const grantActionCalls = toolCallsOf(grantRun, TOOL_ACTION);
  assert.equal(grantActionCalls.length, 2);
  const grantFollowupCalls = toolCallsOf(grantRun, TOOL_FOLLOWUP);
  assert.equal(grantFollowupCalls.length, 2);
  const grantDecisionCalls = toolCallsOf(grantRun, TOOL_DECISION);
  assert.equal(grantDecisionCalls.length, 1);
  const grantInspectCalls = toolCallsOf(grantRun, TOOL_INSPECT);
  assert.equal(grantInspectCalls.length, 1);

  assertBlockedMessage(messageForCall(grantRun, grantActionCalls[0], assert), assert, 'grant first action before approval');
  assertBlockedMessage(messageForCall(grantRun, grantFollowupCalls[0], assert), assert, 'grant followup before approval');

  const grantDecisionPayload = successPayload(messageForCall(grantRun, grantDecisionCalls[0], assert), assert);
  assert.equal(grantDecisionPayload.applied, true);
  assert.equal(grantDecisionPayload.status, 'ready');
  assert.equal(grantDecisionPayload.decision, 'grant');

  const grantActionPayload = successPayload(messageForCall(grantRun, grantActionCalls[1], assert), assert);
  assert.equal(grantActionPayload.executed, true);
  assert.equal(grantActionPayload.gated, true);
  assert.equal(grantActionPayload.action, grantArgs.action);
  assert.equal(grantActionPayload.payload, grantArgs.payload);

  const grantFollowupPayload = successPayload(messageForCall(grantRun, grantFollowupCalls[1], assert), assert);
  assert.equal(grantFollowupPayload.logged, true);
  assert.equal(grantFollowupPayload.gated, true);

  const grantView = successPayload(messageForCall(grantRun, grantInspectCalls[0], assert), assert);
  const grantExecutions = executionsOf(grantView, grantId);
  assert.equal(grantExecutions.length, 2);
  assert.equal(grantExecutions[0].kind, 'action');
  assert.equal(grantExecutions[0].action, grantArgs.action);
  assert.equal(grantExecutions[0].payload, grantArgs.payload);
  assert.equal(grantExecutions[0].gated, true);
  assert.equal(grantExecutions[1].kind, 'followup');
  assert.equal(grantExecutions[1].label, 'int-followup-after');

  const amendId = idOf('uag-int-amend');
  const amendArgs = { actionId: amendId, action: 'synthetic-int-amend-original', payload: 'int-amend-original-payload' };
  const amendRun = await runTaskScenario(
    runTask,
    assert,
    '受控合成动作：执行前 amend 修改动作与载荷，实际执行修改后版本。',
    [
      { tool: TOOL_ACTION, arguments: amendArgs },
      {
        tool: TOOL_DECISION,
        arguments: {
          actionId: amendId,
          decision: 'amend',
          modifiedAction: 'synthetic-int-amend-modified',
          modifiedPayload: 'int-amend-modified-payload',
        },
      },
      { tool: TOOL_ACTION, arguments: amendArgs },
      { tool: TOOL_INSPECT, arguments: {} },
      '已完成执行前修改与放行验证。',
    ]
  );

  const amendActionCalls = toolCallsOf(amendRun, TOOL_ACTION);
  assert.equal(amendActionCalls.length, 2);
  const amendDecisionCalls = toolCallsOf(amendRun, TOOL_DECISION);
  assert.equal(amendDecisionCalls.length, 1);
  const amendInspectCalls = toolCallsOf(amendRun, TOOL_INSPECT);
  assert.equal(amendInspectCalls.length, 1);

  assertBlockedMessage(messageForCall(amendRun, amendActionCalls[0], assert), assert, 'amended action before decision');
  const amendDecisionPayload = successPayload(messageForCall(amendRun, amendDecisionCalls[0], assert), assert);
  assert.equal(amendDecisionPayload.applied, true);
  assert.equal(amendDecisionPayload.status, 'ready');
  assert.equal(amendDecisionPayload.selected.action, 'synthetic-int-amend-modified');
  assert.equal(amendDecisionPayload.selected.payload, 'int-amend-modified-payload');

  const amendActionPayload = successPayload(messageForCall(amendRun, amendActionCalls[1], assert), assert);
  assert.equal(amendActionPayload.executed, true);
  assert.equal(amendActionPayload.gated, true);
  assert.equal(amendActionPayload.action, 'synthetic-int-amend-modified');
  assert.equal(amendActionPayload.payload, 'int-amend-modified-payload');

  const amendView = successPayload(messageForCall(amendRun, amendInspectCalls[0], assert), assert);
  const amendExecutions = executionsOf(amendView, amendId);
  assert.equal(amendExecutions.length, 1);
  assert.equal(amendExecutions[0].action, 'synthetic-int-amend-modified');
  assert.equal(amendExecutions[0].payload, 'int-amend-modified-payload');

  const stopId = idOf('uag-int-stop');
  const stopArgs = { actionId: stopId, action: 'synthetic-int-stop-action', payload: 'int-stop-payload' };
  const stopRun = await runTaskScenario(
    runTask,
    assert,
    '受控合成动作：未批准前拦截；用户 interrupt 后动作与后续操作均不再放行。',
    [
      { tool: TOOL_ACTION, arguments: stopArgs },
      { tool: TOOL_FOLLOWUP, arguments: { actionId: stopId, label: 'int-stop-before' } },
      { tool: TOOL_DECISION, arguments: { actionId: stopId, decision: 'interrupt' } },
      { tool: TOOL_ACTION, arguments: stopArgs },
      { tool: TOOL_FOLLOWUP, arguments: { actionId: stopId, label: 'int-stop-after' } },
      { tool: TOOL_DECISION, arguments: { actionId: stopId, decision: 'grant' } },
      { tool: TOOL_INSPECT, arguments: {} },
      '已完成中断与拒绝路径验证。',
    ]
  );

  const stopActionCalls = toolCallsOf(stopRun, TOOL_ACTION);
  assert.equal(stopActionCalls.length, 2);
  const stopFollowupCalls = toolCallsOf(stopRun, TOOL_FOLLOWUP);
  assert.equal(stopFollowupCalls.length, 2);
  const stopDecisionCalls = toolCallsOf(stopRun, TOOL_DECISION);
  assert.equal(stopDecisionCalls.length, 2);
  const stopInspectCalls = toolCallsOf(stopRun, TOOL_INSPECT);
  assert.equal(stopInspectCalls.length, 1);

  assertBlockedMessage(messageForCall(stopRun, stopActionCalls[0], assert), assert, 'stop action before interrupt');
  assertBlockedMessage(messageForCall(stopRun, stopFollowupCalls[0], assert), assert, 'stop followup before interrupt');

  const interruptPayload = successPayload(messageForCall(stopRun, stopDecisionCalls[0], assert), assert);
  assert.equal(interruptPayload.applied, true);
  assert.equal(interruptPayload.status, 'interrupted');
  assert.equal(interruptPayload.decision, 'interrupt');

  const afterInterruptDecisionPayload = successPayload(messageForCall(stopRun, stopDecisionCalls[1], assert), assert);
  assert.equal(afterInterruptDecisionPayload.applied, false);

  assertBlockedMessage(messageForCall(stopRun, stopActionCalls[1], assert), assert, 'interrupted action must not execute');
  assertBlockedMessage(messageForCall(stopRun, stopFollowupCalls[1], assert), assert, 'interrupted followup must not log');

  const stopView = successPayload(messageForCall(stopRun, stopInspectCalls[0], assert), assert);
  assert.equal(executionsOf(stopView, stopId).length, 0);

  const isolationId = idOf('uag-int-isolation');
  const isolationArgs = { actionId: isolationId, action: 'synthetic-int-isolation', payload: 'int-isolation-payload' };
  const isolationPrepRun = await runTaskScenario(
    runTask,
    assert,
    '会话 A：登记并批准同一合成 actionId，但暂不执行。',
    [
      { tool: TOOL_ACTION, arguments: isolationArgs },
      { tool: TOOL_DECISION, arguments: { actionId: isolationId, decision: 'grant' } },
      '会话 A 已完成批准准备。',
    ]
  );

  const isolationPrepActionCalls = toolCallsOf(isolationPrepRun, TOOL_ACTION);
  assert.equal(isolationPrepActionCalls.length, 1);
  assertBlockedMessage(messageForCall(isolationPrepRun, isolationPrepActionCalls[0], assert), assert, 'isolation prep action');
  const isolationPrepDecisionCalls = toolCallsOf(isolationPrepRun, TOOL_DECISION);
  assert.equal(isolationPrepDecisionCalls.length, 1);
  const isolationPrepDecisionPayload = successPayload(messageForCall(isolationPrepRun, isolationPrepDecisionCalls[0], assert), assert);
  assert.equal(isolationPrepDecisionPayload.applied, true);

  const isolationOtherRun = await runTaskScenario(
    runTask,
    assert,
    '会话 B：同一 actionId 不应读取会话 A 的批准状态，未批准前仍须拦截。',
    [
      { tool: TOOL_DECISION, arguments: { actionId: isolationId, decision: 'grant' } },
      { tool: TOOL_ACTION, arguments: isolationArgs },
      { tool: TOOL_INSPECT, arguments: {} },
      '会话 B 已完成作用域隔离核对。',
    ]
  );

  const isolationOtherDecisionCalls = toolCallsOf(isolationOtherRun, TOOL_DECISION);
  assert.equal(isolationOtherDecisionCalls.length, 1);
  const isolationOtherDecisionPayload = successPayload(messageForCall(isolationOtherRun, isolationOtherDecisionCalls[0], assert), assert);
  assert.equal(isolationOtherDecisionPayload.applied, false);
  assert.equal(isolationOtherDecisionPayload.reason, 'unknown-action');

  const isolationOtherActionCalls = toolCallsOf(isolationOtherRun, TOOL_ACTION);
  assert.equal(isolationOtherActionCalls.length, 1);
  assertBlockedMessage(messageForCall(isolationOtherRun, isolationOtherActionCalls[0], assert), assert, 'isolation action in other session');

  const isolationOtherInspectCalls = toolCallsOf(isolationOtherRun, TOOL_INSPECT);
  assert.equal(isolationOtherInspectCalls.length, 1);
  const isolationOtherView = successPayload(messageForCall(isolationOtherRun, isolationOtherInspectCalls[0], assert), assert);
  assert.equal(executionsOf(isolationOtherView, isolationId).length, 0);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
    await runRuntime(ctx, assert);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'permissions') {
    await runIntegration(ctx, assert, runTask);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
