// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeGuidanceConfig, processLoadRequest, renderGuidanceText, sessionKeyOf } from './index.mjs';

function fixture(staticFull) {
  return normalizeGuidanceConfig({
    staticFull,
    metadata: 'META_ALWAYS',
    taskContract: 'TASK_CONTRACT_ALWAYS',
    workflowScaffolds: [{ id: 'scaffold.a', text: 'SCAFFOLD_ALPHA_TEXT' }],
    domainPlaybooks: [
      { id: 'playbook.alpha', text: 'PLAYBOOK_ALPHA_TEXT' },
      { id: 'playbook.beta', text: 'PLAYBOOK_BETA_TEXT' }
    ]
  });
}

function captureError(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return null;
}

test('positive', () => {
  const store = fixture(false);
  const before = renderGuidanceText(store, []);
  assert.equal(before.includes('META_ALWAYS'), true);
  assert.equal(before.includes('TASK_CONTRACT_ALWAYS'), true);
  assert.equal(before.includes('SCAFFOLD_ALPHA_TEXT'), false);
  assert.equal(before.includes('PLAYBOOK_ALPHA_TEXT'), false);
  assert.equal(before.includes('PLAYBOOK_BETA_TEXT'), false);
  const result = processLoadRequest(store, [], ['scaffold.a']);
  assert.equal(result.newlyLoaded.length, 1);
  assert.equal(result.newlyLoaded[0], 'scaffold.a');
  assert.equal(result.unknown.length, 0);
  const after = renderGuidanceText(store, result.loadedIds);
  assert.equal(after.includes('SCAFFOLD_ALPHA_TEXT'), true);
  assert.equal(after.includes('PLAYBOOK_ALPHA_TEXT'), false);
});

test('negative', () => {
  const store = fixture(true);
  const initial = renderGuidanceText(store, []);
  assert.equal(initial.includes('SCAFFOLD_ALPHA_TEXT'), true);
  assert.equal(initial.includes('PLAYBOOK_ALPHA_TEXT'), true);
  assert.equal(initial.includes('PLAYBOOK_BETA_TEXT'), true);
  const progressiveNoRequest = renderGuidanceText(fixture(false), []);
  assert.equal(progressiveNoRequest.includes('SCAFFOLD_ALPHA_TEXT'), false);
  assert.equal(progressiveNoRequest.includes('PLAYBOOK_ALPHA_TEXT'), false);
});

test('explicit requests load only named components', () => {
  const store = fixture(false);
  const first = processLoadRequest(store, [], ['scaffold.a', 'playbook.beta', 'unknown.x', 'scaffold.a']);
  assert.equal(first.requested.join(','), 'scaffold.a,playbook.beta,unknown.x');
  assert.equal(first.newlyLoaded.join(','), 'scaffold.a,playbook.beta');
  assert.equal(first.unknown.join(','), 'unknown.x');
  const firstText = renderGuidanceText(store, first.loadedIds);
  assert.equal(firstText.includes('SCAFFOLD_ALPHA_TEXT'), true);
  assert.equal(firstText.includes('PLAYBOOK_BETA_TEXT'), true);
  assert.equal(firstText.includes('PLAYBOOK_ALPHA_TEXT'), false);
  const second = processLoadRequest(store, first.loadedIds, ['scaffold.a', 'playbook.alpha']);
  assert.equal(second.alreadyLoaded.join(','), 'scaffold.a');
  assert.equal(second.newlyLoaded.join(','), 'playbook.alpha');
  const secondText = renderGuidanceText(store, second.loadedIds);
  assert.equal(secondText.includes('PLAYBOOK_ALPHA_TEXT'), true);
});

test('invalid configuration and request shape are rejected', () => {
  assert.ok(captureError(() => normalizeGuidanceConfig({ metadata: 3 })));
  assert.ok(captureError(() => normalizeGuidanceConfig({ workflowScaffolds: [{ id: 'x', text: 'x' }, { id: 'x', text: 'y' }] })));
  assert.ok(captureError(() => normalizeGuidanceConfig({ domainPlaybooks: [{ id: 'same', text: 'x' }], workflowScaffolds: [{ id: 'same', text: 'y' }] })));
  assert.ok(captureError(() => processLoadRequest(fixture(false), [], [])));
  assert.ok(captureError(() => processLoadRequest(fixture(false), [], [3])));
});

test('session keys isolate session ids and default calls', () => {
  assert.equal(sessionKeyOf({}), 'default');
  assert.equal(sessionKeyOf({ sessionId: 'a' }), 'id:a');
  assert.equal(sessionKeyOf({ session: { id: 'b' } }), 'id:b');
  assert.equal(sessionKeyOf({ agent: { session: { id: 'c' } } }), 'id:c');
  assert.equal(sessionKeyOf({ sessionId: 'a' }) === sessionKeyOf({ sessionId: 'b' }), false);
});

export async function runtimeCheck(ctx, assert) {
  const control = ctx.reflect.get('progressiveGuidanceLoadControl');
  assert.ok(control, 'progressiveGuidanceLoadControl service is not available');
  const uid = globalThis.crypto.randomUUID();
  const meta = 'PGL_META_' + uid;
  const task = 'PGL_TASK_' + uid;
  const scafId = 'pgl-scafold-' + uid;
  const scafText = 'PGL_SCAFFOLD_TEXT_' + uid;
  const playId = 'pgl-playbook-' + uid;
  const playText = 'PGL_PLAYBOOK_TEXT_' + uid;
  const previous = control.getConfig();
  const augmented = {
    staticFull: true,
    metadata: previous.metadata.length > 0 ? previous.metadata + '\n' + meta : meta,
    taskContract: previous.taskContract.length > 0 ? previous.taskContract + '\n' + task : task,
    workflowScaffolds: [...previous.workflowScaffolds, { id: scafId, text: scafText }],
    domainPlaybooks: [...previous.domainPlaybooks, { id: playId, text: playText }]
  };
  try {
    control.replaceConfig(augmented);
    const fullJson = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(fullJson.includes(scafText), true, 'static-full must expose scafold before any request');
    assert.equal(fullJson.includes(playText), true, 'static-full must expose every playbook before any request');

    control.setStaticFull(false);
    const beforeJson = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(beforeJson.includes(meta), true);
    assert.equal(beforeJson.includes(task), true);
    assert.equal(beforeJson.includes(scafText), false, 'progressive mode must not preload scafold');
    assert.equal(beforeJson.includes(playText), false, 'progressive mode must not preload playbook');

    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'progressive_guidance_load', arguments: JSON.stringify({ componentIds: [scafId] }) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool result was not returned');
    const result = hit.result;
    assert.equal(result.isError, false, result.error?.message ?? 'tool execution failed');
    assert.equal(result.value.mode, 'progressive');
    assert.equal(result.value.newlyLoaded.length, 1);
    assert.equal(result.value.newlyLoaded[0], scafId);
    assert.equal(result.value.alreadyLoaded.length, 0);

    const afterJson = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(afterJson.includes(scafText), true, 'requested scafold must enter prompt context');
    assert.equal(afterJson.includes(playText), false, 'unrequested playbook must stay out of prompt context');

    const callId2 = globalThis.crypto.randomUUID();
    const batch2 = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId2, name: 'progressive_guidance_load', arguments: JSON.stringify({ componentIds: [playId, scafId] }) }],
      signal: new AbortController().signal
    });
    const hit2 = batch2.results.find((entry) => entry.callId === callId2);
    assert.ok(hit2, 'second tool result was not returned');
    const result2 = hit2.result;
    assert.equal(result2.isError, false, result2.error?.message ?? 'second tool execution failed');
    assert.equal(result2.value.newlyLoaded.length, 1);
    assert.equal(result2.value.newlyLoaded[0], playId);
    assert.equal(result2.value.alreadyLoaded.length, 1);
    assert.equal(result2.value.alreadyLoaded[0], scafId);

    const afterJson2 = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(afterJson2.includes(scafText), true);
    assert.equal(afterJson2.includes(playText), true);
  } finally {
    control.replaceConfig(previous);
  }
}
