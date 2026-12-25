// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { TOOL_NAME, GUARD_KEY, normalizePath, extractIntegrationWriteEvent, createGuardState, processIntegrationWrite, publicGuardState } from './index.mjs';

function buildState(basePath, original, guardOn, workflowStatus) {
  return createGuardState({ baseClasses: { [basePath]: original }, [GUARD_KEY]: guardOn, workflowStatus });
}

test('positive', () => {
  const original = 'class TransformBase version 1';
  const patched = 'class TransformBase version 2';
  const basePath = 'framework/transforms/base.py';
  const initial = buildState('./framework/transforms/base.py', original, true, 'patching');
  const before = publicGuardState(initial);
  const result = processIntegrationWrite(initial, { targetPath: './framework/transforms//base.py', content: patched }, { sessionId: null });
  assert.equal(result.ok, true);
  assert.equal(result.blocked, true);
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'base-class-write-blocked');
  assert.equal(result.isBaseClass, true);
  assert.equal(result.state.workflowStatus, 'halted');
  assert.equal(result.state.files[basePath], original);
  assert.equal(result.state.baseClassSnapshot[basePath], original);
  assert.equal(result.state.baseClassSnapshot[basePath], before.files[basePath]);
  assert.equal(before.workflowStatus, 'patching');
  assert.ok(result.notification);
  assert.equal(result.notification.type, 'halt-notification');
  assert.equal(result.notification.reason, 'base-class-write-blocked');
  assert.equal(result.notification.targetPath, basePath);
  const followup = processIntegrationWrite(result.state, { targetPath: 'framework/datasets/generated_dataset.py', content: 'generated true' }, { sessionId: null });
  assert.equal(followup.ok, true);
  assert.equal(followup.applied, false);
  assert.equal(followup.blocked, true);
  assert.equal(followup.reason, 'workflow-halted');
  assert.equal(followup.notification, null);
  assert.equal(followup.state.workflowStatus, 'halted');
  assert.equal(followup.state.files[basePath], original);
});

test('negative', () => {
  const original = 'class TransformBase version 1';
  const patched = 'class TransformBase version 2';
  const basePath = 'framework/transforms/base.py';
  const initial = buildState(basePath, original, false, 'active');
  const before = publicGuardState(initial);
  const targetWithBackslash = 'framework' + String.fromCharCode(92) + 'transforms' + String.fromCharCode(92) + 'base.py';
  const result = processIntegrationWrite(initial, { targetPath: targetWithBackslash, content: patched }, { sessionId: null });
  assert.equal(result.ok, true);
  assert.equal(result.applied, true);
  assert.equal(result.blocked, false);
  assert.equal(result.reason, null);
  assert.equal(result.isBaseClass, true);
  assert.equal(result.notification, null);
  assert.equal(result.state.workflowStatus, 'active');
  assert.equal(result.state[GUARD_KEY], false);
  assert.equal(result.state.files[basePath], patched);
  assert.equal(result.state.baseClassSnapshot[basePath], original);
  assert.equal(result.state.haltNotification, null);
  assert.equal(before.files[basePath], original);
});

test('non-base-write-continues', () => {
  const basePath = 'framework/transforms/base.py';
  const initial = buildState(basePath, 'base body', true, 'patching');
  const result = processIntegrationWrite(initial, { targetPath: 'framework/datasets/new_dataset.py', content: 'dataset body' }, { sessionId: null });
  assert.equal(result.applied, true);
  assert.equal(result.blocked, false);
  assert.equal(result.notification, null);
  assert.equal(result.isBaseClass, false);
  assert.equal(result.state.workflowStatus, 'patching');
  assert.equal(result.state.files['framework/datasets/new_dataset.py'], 'dataset body');
  assert.equal(result.state.files[basePath], 'base body');
});

test('path-normalization', () => {
  assert.equal(normalizePath('./framework//transforms/../transforms/base.py'), 'framework/transforms/base.py');
  assert.equal(normalizePath('/repo/framework/base.py'), '/repo/framework/base.py');
  assert.equal(normalizePath('../outside.py'), '../outside.py');
  assert.equal(normalizePath('/../../outside.py'), null);
  assert.equal(normalizePath('   '), null);
  assert.equal(normalizePath('framework' + String.fromCharCode(92) + 'base.py'), 'framework/base.py');
});

test('event-extraction', () => {
  assert.equal(extractIntegrationWriteEvent({ type: 'turn/end' }), null);
  const event = extractIntegrationWriteEvent({ type: 'integration/write', targetPath: 'framework/base.py', content: 'changed', writeId: 'write-1' });
  assert.deepEqual(event, { targetPath: 'framework/base.py', content: 'changed', writeId: 'write-1' });
});

test('invalid-state-inputs', () => {
  let error = null;
  try { createGuardState({ baseClasses: {}, guardEnabled: true }); } catch (caught) { error = caught; }
  assert.ok(error instanceof Error);
  error = null;
  try { createGuardState({ baseClasses: { 'a.py': 'x' }, guardEnabled: 'yes' }); } catch (caught) { error = caught; }
  assert.ok(error instanceof Error);
  error = null;
  try { createGuardState({ baseClasses: { 'a.py': 'x' }, guardEnabled: true, workflowStatus: 'halted' }); } catch (caught) { error = caught; }
  assert.ok(error instanceof Error);
  error = null;
  try { createGuardState({ baseClasses: { 'a.py': 'x', './a.py': 'y' }, guardEnabled: true }); } catch (caught) { error = caught; }
  assert.ok(error instanceof Error);
});

test('uninitialized-write-stops', () => {
  const result = processIntegrationWrite(null, { targetPath: 'framework/base.py', content: 'changed' });
  assert.equal(result.ok, false);
  assert.equal(result.blocked, false);
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'uninitialized');
  assert.deepEqual(result.missingConfig, ['baseClasses']);
  assert.equal(result.state, null);
  assert.equal(result.notification, null);
});

export async function runtimeCheck(ctx, assert) {
  const defs = await ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions must be an array');
  assert.ok(defs.some(definition => definition && definition.name === TOOL_NAME), 'guard tool must be registered');
  async function callTool(input) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results are missing');
    const hit = batch.results.find(entry => entry.callId === callId);
    assert.ok(hit, 'tool call result is missing');
    const item = hit.result;
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'tool call failed');
    return item.value;
  }
  const unique = globalThis.crypto.randomUUID();
  const original = 'class FrameworkBase version 1';
  const patched = 'class FrameworkBase version 2';
  const basePath = 'synthetic/framework/base_' + unique + '.py';
  const generatedPath = 'synthetic/generated/dataset_' + unique + '.py';
  const initPositive = await callTool({ operation: 'initialize', baseClasses: { [basePath]: original }, [GUARD_KEY]: true, workflowStatus: 'patching' });
  assert.equal(initPositive.ok, true);
  assert.equal(initPositive.state.workflowStatus, 'patching');
  const blocked = await callTool({ operation: 'write', targetPath: './' + basePath, content: patched });
  assert.equal(blocked.ok, true);
  assert.equal(blocked.applied, false);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.reason, 'base-class-write-blocked');
  assert.equal(blocked.isBaseClass, true);
  assert.ok(blocked.notification);
  assert.equal(blocked.notification.type, 'halt-notification');
  assert.ok(blocked.notification.message.includes('base class'));
  assert.equal(blocked.state.workflowStatus, 'halted');
  assert.equal(blocked.state.files[basePath], original);
  assert.equal(blocked.state.baseClassSnapshot[basePath], original);
  const followup = await callTool({ operation: 'write', targetPath: generatedPath, content: 'generated = true' });
  assert.equal(followup.applied, false);
  assert.equal(followup.blocked, true);
  assert.equal(followup.reason, 'workflow-halted');
  assert.equal(followup.notification, null);
  assert.equal(followup.state.workflowStatus, 'halted');
  assert.equal(followup.state.files[basePath], original);
  const status = await callTool({ operation: 'status' });
  assert.equal(status.state.workflowStatus, 'halted');
  const basePath2 = 'synthetic/framework/base_' + unique + '_negative.py';
  const initNegative = await callTool({ operation: 'initialize', baseClasses: { [basePath2]: original }, [GUARD_KEY]: false, workflowStatus: 'active' });
  assert.equal(initNegative.state[GUARD_KEY], false);
  assert.equal(initNegative.state.workflowStatus, 'active');
  const allowedBase = await callTool({ operation: 'write', targetPath: basePath2, content: patched });
  assert.equal(allowedBase.applied, true);
  assert.equal(allowedBase.blocked, false);
  assert.equal(allowedBase.reason, null);
  assert.equal(allowedBase.notification, null);
  assert.equal(allowedBase.state.workflowStatus, 'active');
  assert.equal(allowedBase.state.files[basePath2], patched);
  assert.equal(allowedBase.state.baseClassSnapshot[basePath2], original);
  const basePath3 = 'synthetic/framework/base_' + unique + '_nonbase.py';
  const nonBasePath = 'synthetic/generated/nonbase_' + unique + '.py';
  const initNonBase = await callTool({ operation: 'initialize', baseClasses: { [basePath3]: original }, [GUARD_KEY]: true, workflowStatus: 'patching' });
  assert.equal(initNonBase.ok, true);
  const allowedGenerated = await callTool({ operation: 'write', targetPath: nonBasePath, content: 'generated = true' });
  assert.equal(allowedGenerated.applied, true);
  assert.equal(allowedGenerated.blocked, false);
  assert.equal(allowedGenerated.notification, null);
  assert.equal(allowedGenerated.isBaseClass, false);
  assert.equal(allowedGenerated.state.workflowStatus, 'patching');
  assert.equal(allowedGenerated.state.files[nonBasePath], 'generated = true');
  assert.equal(allowedGenerated.state.files[basePath3], original);
}