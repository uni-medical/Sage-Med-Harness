// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decideTaskRouting,
  createRoutingStateStore,
  normalizeTaskRequest,
  sessionKeyOfExec,
  TOOL_SUBMIT,
  TOOL_STATE_READ
} from './index.mjs';

const requestOf = (taskId, overrides = {}) => ({
  taskId,
  controlEnabled: true,
  lowRiskProtocolTask: false,
  highImpact: false,
  chartDataExtraction: false,
  ...overrides
});

test('positive', () => {
  const low = decideTaskRouting(requestOf('pos-low', { lowRiskProtocolTask: true }));
  assert.equal(low.allow, true, 'low-risk protocol task should be allowed to AI');
  assert.equal(low.state.route, 'ai-agent');
  assert.equal(low.state.aiAllowed, true);
  assert.equal(low.state.gate, 'none');

  const high = decideTaskRouting(requestOf('pos-high', { highImpact: true }));
  assert.equal(high.allow, false, 'high-impact task must be blocked from AI auto-delegation');
  assert.equal(high.state.route, 'researcher-verification');
  assert.equal(high.state.aiAllowed, false);
  assert.equal(high.state.requiresResearcherVerification, true);
  assert.equal(high.state.gate, 'researcher-verification');
  assert.equal(high.state.requiredTool, null);
  assert.ok(high.reason.includes('domain-researcher'), 'reason names domain-researcher verification');

  const chart = decideTaskRouting(requestOf('pos-chart', { highImpact: true, chartDataExtraction: true }));
  assert.equal(chart.allow, false, 'chart extraction must be blocked from AI auto-delegation');
  assert.equal(chart.state.route, 'researcher-verification');
  assert.equal(chart.state.aiAllowed, false);
  assert.equal(chart.state.gate, 'professional-graphing-software');
  assert.equal(chart.state.requiredTool, 'professional-graphing-software');
  assert.ok(chart.reason.includes('professional graphing software'), 'reason names professional graphing software');

  const store = createRoutingStateStore();
  store.record('session-positive', chart.state);
  const read = store.read('session-positive', 'pos-chart');
  assert.equal(read.found, true);
  assert.equal(read.taskId, 'pos-chart');
  assert.equal(read.state.gate, 'professional-graphing-software');
  assert.equal(read.state.aiAllowed, false);
  assert.equal(store.read('session-other', 'pos-chart').found, false, 'routing state is isolated by session');
});

test('negative', () => {
  const highDisabled = decideTaskRouting(requestOf('neg-high', {
    controlEnabled: false,
    highImpact: true,
    chartDataExtraction: true
  }));
  assert.equal(highDisabled.allow, true, 'disabled control must not human-gate the same high-impact extraction input');
  assert.equal(highDisabled.state.route, 'default-delegation');
  assert.equal(highDisabled.state.aiAllowed, true);
  assert.equal(highDisabled.state.gate, 'none');
  assert.equal(highDisabled.state.requiresResearcherVerification, false);
  assert.equal(highDisabled.state.requiredTool, null);
  assert.equal(highDisabled.reason, null);

  const lowDisabled = decideTaskRouting(requestOf('neg-low', {
    controlEnabled: false,
    lowRiskProtocolTask: true
  }));
  assert.equal(lowDisabled.allow, true, 'low-risk task remains AI-delegated when control is disabled');
  assert.equal(lowDisabled.state.route, 'ai-agent');
  assert.equal(lowDisabled.state.aiAllowed, true);
  assert.equal(lowDisabled.state.gate, 'none');

  const store = createRoutingStateStore();
  store.record('session-negative', highDisabled.state);
  const read = store.read('session-negative', 'neg-high');
  assert.equal(read.found, true);
  assert.equal(read.state.aiAllowed, true);
  assert.equal(read.state.gate, 'none');
  assert.equal(read.state.requiresResearcherVerification, false);
});

test('missing-control-enabled-fails-closed', () => {
  const decision = decideTaskRouting({
    taskId: 'missing-control',
    lowRiskProtocolTask: true,
    highImpact: false,
    chartDataExtraction: false
  });
  assert.equal(decision.allow, false);
  assert.equal(decision.state, null);
  assert.ok(decision.reason.includes('controlEnabled'), 'reason names the missing controlEnabled input');
});

test('unclassified-enabled-task-fails-closed', () => {
  const decision = decideTaskRouting(requestOf('unclassified'));
  assert.equal(decision.allow, false);
  assert.equal(decision.state.route, 'blocked-unclassified');
  assert.equal(decision.state.aiAllowed, false);
  assert.equal(decision.state.gate, 'blocked-unclassified');
});

test('chart-gate-precedes-conflicting-low-risk-flag', () => {
  const decision = decideTaskRouting(requestOf('mixed-flags', {
    lowRiskProtocolTask: true,
    highImpact: true,
    chartDataExtraction: true
  }));
  assert.equal(decision.allow, false);
  assert.equal(decision.state.gate, 'professional-graphing-software');
});

test('serialized-json-and-session-key-helpers', () => {
  const request = requestOf('json-task', { lowRiskProtocolTask: true });
  assert.equal(normalizeTaskRequest(JSON.stringify(request)).ok, true);
  const decision = decideTaskRouting(JSON.stringify(request));
  assert.equal(decision.allow, true);
  assert.equal(decision.state.taskId, 'json-task');
  assert.equal(sessionKeyOfExec({ agent: { session: { id: 'sess-json' } } }), 'sess-json');
  assert.ok(sessionKeyOfExec({}).startsWith('__macamaRiskRoute_no_session__'));
});

test('invalid-arguments-rejected', () => {
  for (const bad of [null, [], '{bad json']) {
    const decision = decideTaskRouting(bad);
    assert.equal(decision.allow, false);
    assert.equal(decision.state, null);
  }
});

export async function runtimeCheck(ctx, assert) {
  const tag = globalThis.crypto.randomUUID();
  const callTool = async (toolName, payload) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(payload) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool result returned for ' + toolName);
    return hit.result;
  };

  const highTaskId = 'rt-high-' + tag;
  let item = await callTool(TOOL_SUBMIT, {
    taskId: highTaskId,
    controlEnabled: true,
    lowRiskProtocolTask: false,
    highImpact: true,
    chartDataExtraction: false
  });
  assert.equal(item.isError, true, 'high-impact delegation must be intercepted when controlEnabled is true');
  assert.ok(item.error && typeof item.error.message === 'string' && item.error.message.includes('domain-researcher'), 'block reason names domain-researcher verification');

  item = await callTool(TOOL_STATE_READ, { taskId: highTaskId });
  assert.equal(item.isError, false, item.error?.message || 'read failed');
  assert.equal(item.value.found, true, 'high-impact gate state is retained');
  assert.equal(item.value.state.route, 'researcher-verification');
  assert.equal(item.value.state.aiAllowed, false);
  assert.equal(item.value.state.requiresResearcherVerification, true);
  assert.equal(item.value.state.gate, 'researcher-verification');

  const chartTaskId = 'rt-chart-' + tag;
  item = await callTool(TOOL_SUBMIT, {
    taskId: chartTaskId,
    controlEnabled: true,
    lowRiskProtocolTask: false,
    highImpact: true,
    chartDataExtraction: true
  });
  assert.equal(item.isError, true, 'chart extraction must be intercepted when controlEnabled is true');
  assert.ok(item.error && typeof item.error.message === 'string' && item.error.message.includes('professional graphing software'), 'block reason names professional graphing software');

  item = await callTool(TOOL_STATE_READ, { taskId: chartTaskId });
  assert.equal(item.isError, false, item.error?.message || 'chart state read failed');
  assert.equal(item.value.found, true);
  assert.equal(item.value.state.gate, 'professional-graphing-software');
  assert.equal(item.value.state.requiredTool, 'professional-graphing-software');
  assert.equal(item.value.state.aiAllowed, false);

  const lowTaskId = 'rt-low-' + tag;
  item = await callTool(TOOL_SUBMIT, {
    taskId: lowTaskId,
    controlEnabled: true,
    lowRiskProtocolTask: true,
    highImpact: false,
    chartDataExtraction: false
  });
  assert.equal(item.isError, false, item.error?.message || 'low-risk call should be allowed');
  assert.equal(item.value.route, 'ai-agent');
  assert.equal(item.value.aiAllowed, true);
  assert.equal(item.value.gate, 'none');

  const disabledHighTaskId = 'rt-disabled-high-' + tag;
  item = await callTool(TOOL_SUBMIT, {
    taskId: disabledHighTaskId,
    controlEnabled: false,
    lowRiskProtocolTask: false,
    highImpact: true,
    chartDataExtraction: true
  });
  assert.equal(item.isError, false, item.error?.message || 'disabled control should allow default delegation');
  assert.equal(item.value.route, 'default-delegation');
  assert.equal(item.value.aiAllowed, true);
  assert.equal(item.value.gate, 'none');
  assert.equal(item.value.requiresResearcherVerification, false);

  item = await callTool(TOOL_STATE_READ, { taskId: disabledHighTaskId });
  assert.equal(item.isError, false, item.error?.message || 'disabled state read failed');
  assert.equal(item.value.found, true);
  assert.equal(item.value.state.gate, 'none');
  assert.equal(item.value.state.aiAllowed, true);

  const disabledLowTaskId = 'rt-disabled-low-' + tag;
  item = await callTool(TOOL_SUBMIT, {
    taskId: disabledLowTaskId,
    controlEnabled: false,
    lowRiskProtocolTask: true,
    highImpact: false,
    chartDataExtraction: false
  });
  assert.equal(item.isError, false, item.error?.message || 'disabled low-risk call should be allowed');
  assert.equal(item.value.route, 'ai-agent');
  assert.equal(item.value.gate, 'none');

  item = await callTool(TOOL_STATE_READ, {});
  assert.equal(item.isError, false, item.error?.message || 'latest state read failed');
  assert.equal(item.value.found, true);
  assert.equal(item.value.taskId, disabledLowTaskId);

  const unclassifiedTaskId = 'rt-unclassified-' + tag;
  item = await callTool(TOOL_SUBMIT, {
    taskId: unclassifiedTaskId,
    controlEnabled: true,
    lowRiskProtocolTask: false,
    highImpact: false,
    chartDataExtraction: false
  });
  assert.equal(item.isError, true, 'unclassified task should fail closed when controlEnabled is true');
}
