// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateMetaTool, matchRequirement, extractTrigger } from './index.mjs';

test('positive', () => {
  const user = evaluateMetaTool({ id: 'pos-user-1', type: 'user-request', needsToolAssessment: true }, []);
  assert.equal(user.triggered, true);
  assert.equal(user.accepted, true);
  assert.equal(user.record.eventId, 'pos-user-1');
  assert.equal(user.record.trigger, 'user-request');
  assert.equal(user.record.decisionSource, 'meta-tool');
  assert.equal(user.record.shouldCallTool, true);
  assert.equal(user.record.callTiming, 'now');

  const gap = evaluateMetaTool({
    id: 'pos-gap-1',
    type: 'capability-gap',
    requirment: { requiredCapabilities: ['synthetic-unit-conversion'] }
  }, [{ name: 'synthetic-converter', capabilities: ['synthetic-unit-conversion'] }]);
  assert.equal(gap.triggered, true);
  assert.equal(gap.accepted, true);
  assert.equal(gap.record.trigger, 'capability-gap');
  assert.equal(gap.record.decisionSource, 'meta-tool');
  assert.equal(gap.record.shouldCallTool, true);
  assert.equal(gap.record.callTiming, 'now');
  assert.equal(gap.record.requirement.requiredCapabilities.length, 1);
  assert.equal(gap.record.requirement.requiredCapabilities[0], 'synthetic-unit-conversion');
  assert.equal(gap.record.demandMatch.status, 'selected');
  assert.equal(gap.record.demandMatch.selectedTool.name, 'synthetic-converter');
  assert.equal(gap.record.demandMatch.candidates.length, 1);
});

test('negative', () => {
  const hostMessage = evaluateMetaTool({
    id: 'neg-host-message',
    type: 'user/message',
    data: { content: [{ type: 'text', text: 'synthetic inquiry' }] }
  }, []);
  assert.deepEqual(hostMessage, { triggered: false });
  assert.equal(hostMessage.record, undefined);

  const offRequest = evaluateMetaTool({ id: 'neg-off-request', type: 'user-request', needsToolAssessment: false }, []);
  assert.deepEqual(offRequest, { triggered: false });
  assert.equal(offRequest.record, undefined);

  const unrelated = evaluateMetaTool({ id: 'neg-turn', type: 'turn/end' }, []);
  assert.deepEqual(unrelated, { triggered: false });
});

test('trigger recognition boundaries', () => {
  assert.equal(extractTrigger({ type: 'user-request' }).trigger, 'user-request');
  assert.equal(extractTrigger({ type: 'user-request', needsToolAssessment: false }), null);
  assert.equal(extractTrigger({ type: 'user/message' }), null);
  assert.equal(extractTrigger({ type: 'user/message', data: { needsToolAssessment: true } }).trigger, 'user-request');
  assert.equal(extractTrigger({ type: 'user/message', data: { metatoolCallTiming: { needsToolAssessment: true } } }).trigger, 'user-request');
  assert.equal(extractTrigger({ type: 'capability-gap-event', data: { requirment: { requiredToolName: 'x' } } }).trigger, 'capability-gap');
  assert.equal(extractTrigger(null), null);
});

test('demand matching deterministic boundaries', () => {
  const exact = matchRequirement({ requiredToolName: 'tool-b' }, [
    { name: 'tool-a', capabilities: [] },
    { name: 'tool-b', capabilities: [] }
  ]);
  assert.equal(exact.status, 'selected');
  assert.equal(exact.selectedTool.name, 'tool-b');

  const capMatch = matchRequirement({ requiredCapabilities: ['synthetic-a', 'synthetic-b'] }, [
    { name: 'tool-a', capabilities: ['synthetic-a'] },
    { name: 'tool-b', capabilities: ['synthetic-a', 'synthetic-b'] }
  ]);
  assert.equal(capMatch.status, 'selected');
  assert.equal(capMatch.selectedTool.name, 'tool-b');

  const ambiguous = matchRequirement({ requiredCapabilities: ['synthetic-a'] }, [
    { name: 'tool-a', capabilities: ['synthetic-a'] },
    { name: 'tool-b', capabilities: ['synthetic-a'] }
  ]);
  assert.equal(ambiguous.status, 'ambiguous');
  assert.equal(ambiguous.selectedTool, null);
  assert.equal(ambiguous.candidates.length, 2);

  const mismatch = matchRequirement({ requiredToolName: 'tool-a', requiredCapabilities: ['synthetic-b'] }, [
    { name: 'tool-a', capabilities: ['synthetic-a'] }
  ]);
  assert.equal(mismatch.status, 'unmatched');
  assert.equal(mismatch.selectedTool, null);

  const invalidEmpty = matchRequirement({ requiredCapabilities: [] }, []);
  assert.equal(invalidEmpty.status, 'invalid-requirement');
});

test('unmatched capability-gap still yields timing decision but no selected tool', () => {
  const result = evaluateMetaTool({
    id: 'unmatched-1',
    type: 'capability-gap',
    requirment: { requiredCapabilities: ['missing'] }
  }, [{ name: 'other', capabilities: ['present'] }]);
  assert.equal(result.triggered, true);
  assert.equal(result.record.shouldCallTool, true);
  assert.equal(result.record.callTiming, 'now');
  assert.equal(result.record.demandMatch.status, 'unmatched');
  assert.equal(result.record.demandMatch.selectedTool, null);
});

test('invalid capability-gap requirment is blocked', () => {
  const blocked = evaluateMetaTool({
    id: 'invalid-gap-1',
    type: 'capability-gap',
    requirment: { requiredCapabilities: [] }
  }, []);
  assert.equal(blocked.triggered, true);
  assert.equal(blocked.accepted, false);
  assert.equal(blocked.record.eventId, 'invalid-gap-1');
  assert.equal(blocked.record.shouldCallTool, false);
  assert.equal(blocked.record.callTiming, 'blocked');
  assert.equal(blocked.record.demandMatch.status, 'invalid-requirement');
});

export async function runtimeCheck(ctx, assert) {
  const suffix = globalThis.crypto.randomUUID();

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions must be an array');
  assert.ok(defs.some((d) => d && d.name === 'metatool_call_timing_control'), 'meta-tool must be registered');
  assert.ok(defs.some((d) => d && d.name === 'metatool_read_timing_state'), 'state reader must be registered');

  async function runTool(toolName, input) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'batch result must exist');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  const stateBefore = await runTool('metatool_read_timing_state', {});
  const baseline = stateBefore.records.length;

  const negativeId = 'rc-neg-' + suffix;
  const negative = await runTool('metatool_call_timing_control', {
    event: {
      id: negativeId,
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'synthetic inquiry' }] }
    }
  });
  assert.equal(negative.triggered, false);
  assert.equal(negative.record, undefined);
  const afterNegative = await runTool('metatool_read_timing_state', {});
  assert.equal(afterNegative.records.length, baseline);

  const userId = 'rc-user-' + suffix;
  const userResult = await runTool('metatool_call_timing_control', {
    event: { id: userId, type: 'user-request', needsToolAssessment: true }
  });
  assert.equal(userResult.triggered, true);
  assert.equal(userResult.accepted, true);
  assert.equal(userResult.record.eventId, userId);
  assert.equal(userResult.record.trigger, 'user-request');
  assert.equal(userResult.record.decisionSource, 'meta-tool');
  assert.equal(userResult.record.shouldCallTool, true);
  assert.equal(userResult.record.callTiming, 'now');

  const syntheticCapability = 'synthetic-cap-' + suffix;
  const syntheticTool = 'rc_synthetic_tool_' + suffix;
  const gapId = 'rc-gap-' + suffix;
  const gapResult = await runTool('metatool_call_timing_control', {
    event: {
      id: gapId,
      type: 'capability-gap',
      requirment: { requiredCapabilities: [syntheticCapability] }
    },
    tools: [{ name: syntheticTool, capabilities: [syntheticCapability] }]
  });
  assert.equal(gapResult.triggered, true);
  assert.equal(gapResult.record.trigger, 'capability-gap');
  assert.equal(gapResult.record.demandMatch.status, 'selected');
  assert.equal(gapResult.record.demandMatch.selectedTool.name, syntheticTool);

  const hostGapId = 'rc-hostgap-' + suffix;
  const hostGap = await runTool('metatool_call_timing_control', {
    event: {
      id: hostGapId,
      type: 'capability-gap',
      requirment: { requiredToolName: 'metatool_read_timing_state' }
    }
  });
  assert.equal(hostGap.triggered, true);
  assert.equal(hostGap.record.demandMatch.status, 'selected');
  assert.equal(hostGap.record.demandMatch.selectedTool.name, 'metatool_read_timing_state');

  const stateAfter = await runTool('metatool_read_timing_state', {});
  const ids = stateAfter.records.map((r) => r.eventId);
  assert.ok(ids.indexOf(userId) !== -1, 'positive user event must be recorded');
  assert.ok(ids.indexOf(gapId) !== -1, 'positive gap event must be recorded');
  assert.ok(ids.indexOf(negativeId) === -1, 'negative event must not be recorded');
}