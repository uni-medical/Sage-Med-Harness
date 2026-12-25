// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, createState, normalizeTools, normalizeStacks, flattenStackTools, normalizeDisplayedFile, renderContext, appendWorkspaceRequest, appendToolResult, formatToolResult, resolveSessionKey, apply } from './index.mjs';
test('positive', () => {
  let state = createState();
  const fileId = 'FILE-POS-1';
  const toolName = 'scan_skull_pos';
  const toolDescription = 'Removes skull from the selected T1 scan.';
  const resultMarker = 'MASK-POS-1';
  const request = appendWorkspaceRequest(state, {
    request: 'remove the skull from this scan',
    displayedFile: { id: fileId, name: 'T1-POS.nii' }
  });
  assert.equal(request.ok, true);
  state = request.state;
  const result = appendToolResult(state, {
    tool: toolName,
    result: { mask: resultMarker }
  });
  assert.equal(result.ok, true);
  state = result.state;
  const tools = flattenStackTools(normalizeStacks([
    { name: 'medmcp-neuro', tools: [{ name: toolName, description: toolDescription }] }
  ]));
  const text = renderContext(state, tools);
  assert.equal(text.includes(fileId), true, 'displayed file identifier injected');
  assert.equal(text.includes('remove the skull from this scan'), true, 'workspace request appended');
  assert.equal(text.includes(toolName + ': ' + toolDescription), true, 'exposed tool description supplied');
  assert.equal(text.includes(resultMarker), true, 'tool result forwarded');
  assert.equal(text.includes('[medContextMemory]'), true, 'prompt segment produced by mechanism');
});
test('negative', () => {
  const state = createState();
  const text = renderContext(state, []);
  const requestText = 'remove the skull from this scan';
  assert.equal(text, '');
  assert.equal(text.includes('FILE-NEG-1'), false);
  assert.equal(text.includes(requestText), false);
  assert.equal(text.includes('scan_skull_neg'), false);
});
test('request-note-and-missing-input', () => {
  const file = normalizeDisplayedFile({ id: 'FILE-A', name: 'T1-A.nii' });
  assert.equal(file, 'id=FILE-A name=T1-A.nii');
  assert.equal(normalizeDisplayedFile('FILE-B'), 'FILE-B');
  const empty = createState();
  const missing = appendWorkspaceRequest(empty, { displayedFile: 'FILE-C' });
  assert.equal(missing.ok, false);
  assert.equal(empty.entries.length, 0);
  const first = appendWorkspaceRequest(empty, { request: 'first request', displayedFile: 'FILE-C' });
  assert.equal(first.ok, true);
  assert.equal(first.state.entries[0].file, 'FILE-C');
  const second = appendWorkspaceRequest(first.state, { request: 'second request' });
  assert.equal(second.ok, true);
  assert.equal(second.state.entries[1].file, undefined);
});
test('tool-result-and-tool-normalization', () => {
  assert.equal(formatToolResult(null), 'null');
  assert.equal(formatToolResult({ marker: 'M' }).includes('M'), true);
  const state = createState();
  const missing = appendToolResult(state, { tool: 'scan' });
  assert.equal(missing.ok, false);
  const added = appendToolResult(state, { tool: 'scan', result: { mask: 'MASK-9' } });
  assert.equal(added.ok, true);
  assert.equal(renderContext(added.state, []).includes('MASK-9'), true);
  const tools = flattenStackTools(normalizeStacks([{ name: 'st', tools: [{ name: 'scan', description: 'desc' }] }]));
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'scan');
  assert.equal(tools[0].stack, 'st');
});
test('session-and-plugin-contract', () => {
  assert.equal(resolveSessionKey({ session: { id: 'S1' } }), 'S1');
  assert.equal(resolveSessionKey({ agent: { session: { id: 'S2' } } }), 'S2');
  assert.equal(resolveSessionKey(null), 'default');
  assert.equal(typeof apply, 'function');
  assert.equal(inject.includes('systemPrompt'), true);
  assert.equal(name.length > 0, true);
});
function assembledText(assembled) {
  const parts = [];
  for (const key of ['sections', 'contexts', 'variables', 'tools']) {
    if (assembled && assembled[key] !== undefined) {
      try {
        parts.push(JSON.stringify(assembled[key]));
      } catch (err) {
        parts.push(String(assembled[key]));
      }
    }
  }
  return parts.join('\n');
}
export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('medContextMemory');
  assert.ok(service, 'medContextMemory service must be registered');
  const stamp = String(Date.now()) + '-' + String(Math.floor(Math.random() * 1000000000));
  const fileId = 'FILE-RT-' + stamp;
  const toolName = 'scan_tool_' + stamp;
  const toolDescription = 'Selected-scan description ' + stamp;
  const resultMarker = 'RESULT-' + stamp;
  const requestText = 'remove the skull from this scan ' + stamp;
  try {
    const stacks = service.setInstalledStacks([
      { name: 'stack-' + stamp, tools: [{ name: toolName, description: toolDescription }] }
    ]);
    assert.equal(stacks.ok, true, 'stacks update must succeed');
    const requested = service.recordWorkspaceRequest(null, {
      request: requestText,
      displayedFile: { id: fileId, name: 'T1-RT.nii' }
    });
    assert.equal(requested.ok, true, 'workspace request must be recorded');
    const returned = service.recordToolResult(null, {
      tool: toolName,
      result: { mask: resultMarker }
    });
    assert.equal(returned.ok, true, 'tool result must be recorded');
    const assembled = await ctx.systemPrompt.assemble({});
    const text = assembledText(assembled);
    assert.equal(text.includes(fileId), true, 'current displayed file note must be present');
    assert.equal(text.includes(requestText), true, 'workspace request must be present');
    assert.equal(text.includes(toolName), true, 'exposed tool name must be present');
    assert.equal(text.includes(toolDescription), true, 'exposed tool description must be present');
    assert.equal(text.includes(resultMarker), true, 'completed tool result must be present');
    service.resetSession(null);
    service.setInstalledStacks([]);
    const cleared = await ctx.systemPrompt.assemble({});
    const clearedText = assembledText(cleared);
    assert.equal(clearedText.includes(fileId), false, 'file note must disappear after reset');
    assert.equal(clearedText.includes(resultMarker), false, 'tool result must disappear after reset');
    assert.equal(clearedText.includes(toolDescription), false, 'stack tool description must disappear after reset');
  } finally {
    try {
      service.resetSession(null);
      service.setInstalledStacks([]);
    } catch (err) {}
  }
}