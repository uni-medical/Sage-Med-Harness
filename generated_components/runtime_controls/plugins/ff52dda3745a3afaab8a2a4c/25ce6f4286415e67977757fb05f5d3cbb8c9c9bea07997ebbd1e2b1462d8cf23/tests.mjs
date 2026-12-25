// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspace, applyWorkspaceEvent, renderWorkspaceSummary, resolveSessionId, resolveExecSessionId } from './index.mjs';

const TOOL_NAME = 'ctxmem-workspace';

function collectPromptText(value) {
  const pieces = [];
  const seen = new Set();
  const visit = (node, depth) => {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      pieces.push(node);
      return;
    }
    if (typeof node !== 'object' || depth > 8 || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    for (const key of Object.keys(node)) visit(node[key], depth + 1);
  };
  visit(value, 0);
  return pieces.join('\n');
}

async function callWorkspace(ctx, assert, action, payload) {
  const callId = `ctxmem-probe-${globalThis.crypto.randomUUID()}`;
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: TOOL_NAME,
      arguments: JSON.stringify({ action, ...payload })
    }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit);
  const item = hit.result;
  assert.equal(item.isError, false, item.error && item.error.message);
  return item.value;
}

test('positive', () => {
  const initial = createWorkspace();
  assert.equal(renderWorkspaceSummary(initial), '');

  let step = applyWorkspaceEvent(initial, {
    action: 'commit',
    objectId: 'ctxmem-test-outer',
    label: 'organ',
    cells: ['v1', 'v2'],
    prompts: ['prompt-outer']
  });
  assert.equal(step.result.ok, true);
  assert.equal(renderWorkspaceSummary(initial), '');
  const before = renderWorkspaceSummary(step.state);
  assert.ok(before.includes('ctxmem-test-outer'));

  step = applyWorkspaceEvent(step.state, {
    action: 'commit',
    objectId: 'ctxmem-test-inner',
    label: 'lesion',
    cells: ['v2', 'v3'],
    prompts: ['prompt-inner'],
    takeOver: true
  });
  assert.equal(step.result.ok, true);
  assert.deepEqual(step.result.takenOver, ['v2']);
  assert.deepEqual(step.state.owners, {
    v1: 'ctxmem-test-outer',
    v2: 'ctxmem-test-inner',
    v3: 'ctxmem-test-inner'
  });
  assert.deepEqual(step.state.objects['ctxmem-test-outer'].cells, ['v1']);
  let text = renderWorkspaceSummary(step.state);
  assert.ok(text.includes('ctxmem-test-inner'));
  assert.ok(!text.includes('v2->ctxmem-test-outer'));
  assert.ok(text !== before);

  step = applyWorkspaceEvent(step.state, { action: 'reopen', objectId: 'ctxmem-test-outer' });
  assert.equal(step.result.ok, true);
  assert.equal(step.result.current.reopens, 'ctxmem-test-outer');
  step = applyWorkspaceEvent(step.state, {
    action: 'edit',
    objectId: 'ctxmem-test-outer',
    prompts: ['correction']
  });
  assert.equal(step.result.ok, true);
  step = applyWorkspaceEvent(step.state, {
    action: 'commit',
    objectId: 'ctxmem-test-outer',
    cells: ['v1', 'v4']
  });
  assert.equal(step.result.ok, true);
  assert.deepEqual(step.state.owners, {
    v1: 'ctxmem-test-outer',
    v2: 'ctxmem-test-inner',
    v3: 'ctxmem-test-inner',
    v4: 'ctxmem-test-outer'
  });
  assert.deepEqual(step.state.objects['ctxmem-test-outer'].prompts, ['prompt-outer', 'correction']);
  assert.equal(step.state.current, null);
  text = renderWorkspaceSummary(step.state);
  assert.ok(text.includes('correction'));

  step = applyWorkspaceEvent(step.state, {
    action: 'commit',
    objectId: 'ctxmem-test-helper',
    label: 'helper',
    temporary: true,
    cells: ['v9']
  });
  assert.equal(step.result.ok, true);
  step = applyWorkspaceEvent(step.state, { action: 'delete', objectId: 'ctxmem-test-helper' });
  assert.equal(step.result.ok, true);
  assert.equal(step.state.objects['ctxmem-test-helper'], undefined);
  assert.equal(step.state.owners.v9, undefined);
  text = renderWorkspaceSummary(step.state);
  assert.ok(!text.includes('ctxmem-test-helper'));
});

test('negative', () => {
  const disabled = createWorkspace();
  assert.equal(renderWorkspaceSummary(disabled), '');

  let step = applyWorkspaceEvent(disabled, {
    action: 'commit',
    objectId: 'ctxmem-neg-outer',
    label: 'organ',
    cells: ['n1', 'n2']
  });
  assert.equal(step.result.ok, true);
  const before = renderWorkspaceSummary(step.state);

  step = applyWorkspaceEvent(step.state, {
    action: 'commit',
    objectId: 'ctxmem-neg-inner',
    label: 'lesion',
    cells: ['n2', 'n3'],
    prompts: ['inner']
  });
  assert.equal(step.result.ok, false);
  assert.equal(step.result.reason, 'leak_reported');
  assert.deepEqual(step.result.conflicts, [{ cell: 'n2', ownerId: 'ctxmem-neg-outer' }]);
  assert.deepEqual(step.state.owners, {
    n1: 'ctxmem-neg-outer',
    n2: 'ctxmem-neg-outer'
  });
  assert.equal(step.state.objects['ctxmem-neg-inner'], undefined);
  const text = renderWorkspaceSummary(step.state);
  assert.ok(text !== before);
  assert.ok(text.includes('leaks (1)'));
  assert.ok(text.includes('n2->ctxmem-neg-outer'));
  assert.ok(text.includes('ctxmem-neg-inner'));
  assert.equal(renderWorkspaceSummary(createWorkspace()), '');
});

test('reopen is required before changing a commited object', () => {
  let step = applyWorkspaceEvent(createWorkspace(), {
    action: 'commit',
    objectId: 'obj1',
    cells: ['a', 'b'],
    prompts: ['p1']
  });
  assert.equal(step.result.ok, true);
  step = applyWorkspaceEvent(step.state, { action: 'edit', objectId: 'obj1', prompts: ['too-early'] });
  assert.equal(step.result.ok, false);
  assert.equal(step.result.reason, 'reopen_required');
  step = applyWorkspaceEvent(step.state, { action: 'reopen', objectId: 'obj1' });
  assert.equal(step.result.ok, true);
  step = applyWorkspaceEvent(step.state, { action: 'edit', objectId: 'obj1', prompts: ['fix'] });
  assert.equal(step.result.ok, true);
  step = applyWorkspaceEvent(step.state, { action: 'commit', objectId: 'obj1', cells: ['a', 'c'] });
  assert.equal(step.result.ok, true);
  assert.deepEqual(step.state.owners, { a: 'obj1', c: 'obj1' });
  assert.deepEqual(step.state.objects.obj1.cells, ['a', 'c']);
  assert.deepEqual(step.state.objects.obj1.prompts, ['p1', 'fix']);
});

test('leak remains until resolved by explicit takeover', () => {
  let step = applyWorkspaceEvent(createWorkspace(), {
    action: 'commit',
    objectId: 'outer',
    cells: ['x1', 'x2']
  });
  step = applyWorkspaceEvent(step.state, {
    action: 'commit',
    objectId: 'inner',
    cells: ['x2', 'x3'],
    takeOver: false
  });
  assert.equal(step.result.ok, false);
  assert.equal(step.state.leaks.length, 1);
  step = applyWorkspaceEvent(step.state, { action: 'view', cellId: 'x2' });
  assert.equal(step.result.cell.ownerId, 'outer');
  step = applyWorkspaceEvent(step.state, {
    action: 'commit',
    objectId: 'inner',
    cells: ['x2', 'x3'],
    takeOver: true
  });
  assert.equal(step.result.ok, true);
  assert.equal(step.state.leaks.length, 0);
  const text = renderWorkspaceSummary(step.state);
  assert.ok(text.includes('leaks (0)'));
  assert.ok(!text.includes('x2->outer'));
});

test('temporary objects can be deleted but commited objects cannot', () => {
  let step = applyWorkspaceEvent(createWorkspace(), {
    action: 'commit',
    objectId: 'keep',
    cells: ['k1']
  });
  step = applyWorkspaceEvent(step.state, { action: 'delete', objectId: 'keep' });
  assert.equal(step.result.ok, false);
  assert.equal(step.result.reason, 'not_temporary');
  step = applyWorkspaceEvent(step.state, {
    action: 'commit',
    objectId: 'tmp',
    cells: ['t1', 't2'],
    temporary: true
  });
  assert.equal(step.result.ok, true);
  step = applyWorkspaceEvent(step.state, { action: 'delete', objectId: 'tmp' });
  assert.equal(step.result.ok, true);
  assert.equal(step.state.objects.tmp, undefined);
  assert.equal(step.state.owners.t1, undefined);
  assert.equal(step.state.owners.t2, undefined);
  const stats = applyWorkspaceEvent(step.state, { action: 'stats' });
  assert.equal(stats.result.stats.objects, 1);
  assert.equal(stats.result.stats.commitedCells, 1);
});

test('view and stats read the same workspace', () => {
  let step = applyWorkspaceEvent(createWorkspace(), {
    action: 'commit',
    objectId: 'o',
    label: 'organ',
    cells: ['p', 'q'],
    prompts: ['prompt']
  });
  step = applyWorkspaceEvent(step.state, { action: 'view', cellId: 'q' });
  assert.equal(step.result.cell.ownerId, 'o');
  assert.equal(step.result.commitedCells, 2);
  step = applyWorkspaceEvent(step.state, { action: 'view', cellId: 'missing' });
  assert.equal(step.result.cell.ownerId, null);
  step = applyWorkspaceEvent(step.state, { action: 'stats' });
  assert.deepEqual(step.result.stats, {
    objects: 1,
    commitedCells: 2,
    temporaryObjects: 0,
    currentPrompts: 0,
    leaks: 0,
    leakeConflicts: 0
  });
});

test('invalid events and session boundary helpers', () => {
  assert.throws(() => applyWorkspaceEvent(createWorkspace(), { action: 'commit', cells: 'not-array' }), Error);
  assert.throws(() => applyWorkspaceEvent(createWorkspace(), { action: 'commit', cells: [''] }), Error);
  let step = applyWorkspaceEvent(createWorkspace(), { action: 'commit', cells: [] });
  assert.equal(step.result.ok, false);
  assert.equal(step.result.reason, 'cells_required');
  step = applyWorkspaceEvent(createWorkspace(), { action: 'unknown' });
  assert.equal(step.result.ok, false);
  assert.equal(step.result.reason, 'unknown_action');
  step = applyWorkspaceEvent(createWorkspace(), { action: 'open', image: 'im1' });
  assert.equal(step.result.ok, true);
  step = applyWorkspaceEvent(step.state, { action: 'open', image: 'im1' });
  assert.equal(step.result.ok, true);
  step = applyWorkspaceEvent(step.state, { action: 'open', image: 'im2' });
  assert.equal(step.result.ok, false);
  assert.equal(step.result.reason, 'image_locked');

  assert.equal(resolveSessionId({ sessionId: 's1' }), 's1');
  assert.equal(resolveSessionId({ session: { id: 's2' } }), 's2');
  assert.equal(resolveSessionId({ agent: { session: { id: 's3' } } }), 's3');
  assert.equal(resolveSessionId({}), 'default');
  assert.equal(resolveExecSessionId({ agent: { session: { id: 'e1' } } }), 'e1');
  assert.equal(resolveExecSessionId({ agent: { session: 'e2' } }), 'e2');
  assert.equal(resolveExecSessionId({}), 'default');
});

export async function runtimeCheck(ctx, assert) {
  const token = globalThis.crypto.randomUUID();
  const outerId = `ctxmem-outer-${token}`;
  const innerId = `ctxmem-inner-${token}`;
  const tempId = `ctxmem-temp-${token}`;
  const c1 = `ctxmem-cell-${token}-1`;
  const c2 = `ctxmem-cell-${token}-2`;
  const c3 = `ctxmem-cell-${token}-3`;
  const c4 = `ctxmem-cell-${token}-4`;
  const c5 = `ctxmem-cell-${token}-5`;

  let value = await callWorkspace(ctx, assert, 'commit', {
    objectId: outerId,
    label: `outer ${token}`,
    cells: [c1, c2],
    prompts: [`outer prom ${token}`]
  });
  assert.equal(value.ok, true);
  assert.equal(value.objectId, outerId);

  value = await callWorkspace(ctx, assert, 'view', { cellId: c2 });
  assert.equal(value.cell.ownerId, outerId);

  value = await callWorkspace(ctx, assert, 'commit', {
    objectId: innerId,
    label: `inner ${token}`,
    cells: [c2, c3],
    prompts: [`inner prom ${token}`]
  });
  assert.equal(value.ok, false);
  assert.equal(value.reason, 'leak_reported');
  assert.ok(value.conflicts.some((entry) => entry.cell === c2 && entry.ownerId === outerId));

  value = await callWorkspace(ctx, assert, 'view', { cellId: c2 });
  assert.equal(value.cell.ownerId, outerId);

  let text = collectPromptText(await ctx.systemPrompt.assemble({}));
  assert.ok(text.includes(innerId));
  assert.ok(text.includes(`${c2}->${outerId}`));

  value = await callWorkspace(ctx, assert, 'commit', {
    objectId: innerId,
    label: `inner ${token}`,
    cells: [c2, c3],
    prompts: [`inner prom ${token}`],
    takeOver: true
  });
  assert.equal(value.ok, true);
  assert.ok(Array.isArray(value.takenOver) && value.takenOver.includes(c2));

  value = await callWorkspace(ctx, assert, 'view', { cellId: c2 });
  assert.equal(value.cell.ownerId, innerId);
  value = await callWorkspace(ctx, assert, 'view', { cellId: c3 });
  assert.equal(value.cell.ownerId, innerId);
  value = await callWorkspace(ctx, assert, 'view', {});
  const outerRecord = value.objects.find((obj) => obj.id === outerId);
  assert.ok(outerRecord);
  assert.deepEqual(outerRecord.cells, [c1]);

  const textAfterTakeOver = collectPromptText(await ctx.systemPrompt.assemble({}));
  assert.ok(textAfterTakeOver !== text);
  assert.ok(!textAfterTakeOver.includes(`${c2}->${outerId}`));

  value = await callWorkspace(ctx, assert, 'reopen', { objectId: outerId });
  assert.equal(value.ok, true);
  assert.equal(value.current.reopens, outerId);
  value = await callWorkspace(ctx, assert, 'edit', {
    objectId: outerId,
    prompts: [`fix ${token}`]
  });
  assert.equal(value.ok, true);
  value = await callWorkspace(ctx, assert, 'commit', {
    objectId: outerId,
    cells: [c1, c4]
  });
  assert.equal(value.ok, true);

  value = await callWorkspace(ctx, assert, 'view', { cellId: c4 });
  assert.equal(value.cell.ownerId, outerId);
  value = await callWorkspace(ctx, assert, 'view', { cellId: c2 });
  assert.equal(value.cell.ownerId, innerId);

  const textAfterFix = collectPromptText(await ctx.systemPrompt.assemble({}));
  assert.ok(textAfterFix.includes(`fix ${token}`));

  value = await callWorkspace(ctx, assert, 'commit', {
    objectId: tempId,
    label: `temp ${token}`,
    cells: [c5],
    temporary: true
  });
  assert.equal(value.ok, true);
  value = await callWorkspace(ctx, assert, 'delete', { objectId: tempId });
  assert.equal(value.ok, true);
  value = await callWorkspace(ctx, assert, 'view', { cellId: c5 });
  assert.equal(value.cell.ownerId, null);
  value = await callWorkspace(ctx, assert, 'view', {});
  assert.equal(value.objects.some((obj) => obj.id === tempId), false);

  value = await callWorkspace(ctx, assert, 'delete', { objectId: outerId });
  assert.equal(value.ok, false);
  assert.equal(value.reason, 'not_temporary');

  value = await callWorkspace(ctx, assert, 'stats', {});
  assert.ok(value.stats.commitedCells >= 4);
}
