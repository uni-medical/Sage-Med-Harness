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

async function callWorkspace(ctx, assert, action, fields) {
  const payload = fields || {};
  const callId = `ctxmem-check-${globalThis.crypto.randomUUID()}`;
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: 'ctxmem-workspace',
      arguments: JSON.stringify({ action, ...payload })
    }],
    signal: new AbortController().signal
  });
  assert.ok(batch);
  assert.ok(Array.isArray(batch.results));
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit);
  const item = hit.result;
  assert.ok(item);
  assert.equal(item.isError, false, item.error && item.error.message);
  return item.value;
}

function decodeToolPayload(raw) {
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

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const token = globalThis.crypto.randomUUID();
  const outerId = `ctxmem-outer-${token}`;
  const innerId = `ctxmem-inner-${token}`;
  const tempId = `ctxmem-temp-${token}`;
  const c1 = `ctxmem-cell-${token}-1`;
  const c2 = `ctxmem-cell-${token}-2`;
  const c3 = `ctxmem-cell-${token}-3`;
  const c4 = `ctxmem-cell-${token}-4`;
  const c5 = `ctxmem-cell-${token}-5`;
  const pHouter = `outer-prompt-${token}`;
  const pHinner = `inner-prompt-${token}`;
  const pFix = `fix-prompt-${token}`;

  let text = collectPromptText(await ctx.systemPrompt.assemble({}));
  assert.equal(text.includes(outerId), false);

  let value = await callWorkspace(ctx, assert, 'commit', {
    objectId: outerId,
    label: `outer-${token}`,
    cells: [c1, c2],
    prompts: [pHouter]
  });
  assert.equal(value.ok, true);
  assert.equal(value.objectId, outerId);

  value = await callWorkspace(ctx, assert, 'view', { cellId: c2 });
  assert.equal(value.ok, true);
  assert.equal(value.cell.ownerId, outerId);

  text = collectPromptText(await ctx.systemPrompt.assemble({}));
  assert.equal(text.includes(outerId), true);
  assert.equal(text.includes(pHouter), true);

  value = await callWorkspace(ctx, assert, 'commit', {
    objectId: innerId,
    label: `inner-${token}`,
    cells: [c2, c3],
    prompts: [pHinner]
  });
  // 原文规则：未显式请求接管的重叠必须作为泄漏报告，拒绝静默接受。
  assert.equal(value.ok, false);
  assert.equal(value.reason, 'leak_reported');
  assert.equal(Array.isArray(value.conflicts), true);
  assert.equal(value.conflicts.some((entry) => entry.cell === c2 && entry.ownerId === outerId), true);

  value = await callWorkspace(ctx, assert, 'view', { cellId: c2 });
  assert.equal(value.cell.ownerId, outerId);

  value = await callWorkspace(ctx, assert, 'view', {});
  assert.equal(value.objects.some((obj) => obj.id === innerId), false);
  assert.equal(value.leaks.some((leak) => leak.objectId === innerId && Array.isArray(leak.conflicts) && leak.conflicts.some((item) => item.cell === c2 && item.ownerId === outerId)), true);

  text = collectPromptText(await ctx.systemPrompt.assemble({}));
  assert.equal(text.includes(innerId), true);
  assert.equal(text.includes(`${c2}->${outerId}`), true);

  value = await callWorkspace(ctx, assert, 'commit', {
    objectId: innerId,
    label: `inner-${token}`,
    cells: [c2, c3],
    prompts: [pHinner],
    takeOver: true
  });
  // 原文规则：显式请求接管时，冲突单元从原归属对象转给新对象。
  assert.equal(value.ok, true);
  assert.equal(Array.isArray(value.takenOver), true);
  assert.equal(value.takenOver.includes(c2), true);

  value = await callWorkspace(ctx, assert, 'view', { cellId: c2 });
  assert.equal(value.cell.ownerId, innerId);
  value = await callWorkspace(ctx, assert, 'view', { cellId: c3 });
  assert.equal(value.cell.ownerId, innerId);

  value = await callWorkspace(ctx, assert, 'view', {});
  assert.equal(value.leaks.some((leak) => leak.objectId === innerId), false);
  const outerRecord = value.objects.find((obj) => obj.id === outerId);
  assert.ok(outerRecord);
  assert.equal(outerRecord.cells.includes(c1), true);
  assert.equal(outerRecord.cells.includes(c2), false);

  const textAfterTakeOver = collectPromptText(await ctx.systemPrompt.assemble({}));
  assert.notEqual(textAfterTakeOver, text);
  assert.equal(textAfterTakeOver.includes(`${c2}->${outerId}`), false);

  value = await callWorkspace(ctx, assert, 'delete', { objectId: outerId });
  // 非临时已提交对象不可删除。
  assert.equal(value.ok, false);
  assert.equal(value.reason, 'not_temporary');

  value = await callWorkspace(ctx, assert, 'reopen', { objectId: outerId });
  assert.equal(value.ok, true);
  assert.equal(value.current.reopens, outerId);

  value = await callWorkspace(ctx, assert, 'edit', {
    objectId: outerId,
    prompts: [pFix]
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
  assert.equal(textAfterFix.includes(pFix), true);

  value = await callWorkspace(ctx, assert, 'commit', {
    objectId: tempId,
    label: `temp-${token}`,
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

  value = await callWorkspace(ctx, assert, 'stats', {});
  assert.equal(value.ok, true);
  assert.equal(value.action, 'stats');
  assert.equal(value.stats.objects >= 2, true);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const token = globalThis.crypto.randomUUID();
  const objectId = `ctxmem-run-object-${token}`;
  const c1 = `ctxmem-run-cell-${token}-1`;
  const c2 = `ctxmem-run-cell-${token}-2`;
  const pCommit = `ctxmem-run-prompt-${token}`;

  const result = await runTask({
    prompt: 'Use ctxmem-workspace to commit one structured object with two cells, then confirm completion.',
    responses: [
      {
        tool: 'ctxmem-workspace',
        arguments: {
          action: 'commit',
          objectId,
          label: `run-object-${token}`,
          cells: [c1, c2],
          prompts: [pCommit]
        }
      },
      '完成'
    ]
  });

  assert.ok(result);
  assert.ok(Array.isArray(result.requests));
  assert.ok(Array.isArray(result.events));
  assert.equal(result.requests.length >= 2, true);

  const call = result.events.find((event) => event.type === 'tool/call' && event.data && event.data.name === 'ctxmem-workspace');
  assert.ok(call);
  assert.ok(call.data && call.data.callId);

  const resultEvent = result.events.find((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId);
  assert.ok(resultEvent);
  const message = resultEvent.data.message;
  assert.notEqual(message.isError, true);

  const payload = decodeToolPayload(message.content);
  assert.equal(payload.ok, true);
  assert.equal(payload.action, 'committed');
  assert.equal(payload.objectId, objectId);
  assert.equal(Array.isArray(payload.cells), true);
  assert.equal(payload.cells.includes(c1), true);
  assert.equal(payload.cells.includes(c2), true);
}
