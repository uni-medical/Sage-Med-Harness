// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, normalizePolicy, evaluateToolCall, gateServiceName } from './index.mjs';

function writeCall(target) {
  return { name: 'write_file', arguments: { path: target } };
}

test('positive', () => {
  const policy = { protectedPaths: ['/shared/source'], writeTools: ['write_file'] };
  const decision = evaluateToolCall(writeCall('/shared/source/extract.csv'), policy);
  assert.equal(typeof decision, 'string');
  assert.ok(decision.includes('受保护'), decision);
  assert.ok(decision.includes('/shared/source/extract.csv'), decision);
});

test('negative', () => {
  const policy = { protectedPaths: [], writeTools: ['write_file'] };
  const decision = evaluateToolCall(writeCall('/shared/source/extract.csv'), policy);
  assert.equal(decision, undefined);
});

test('default empty policy leaves writes and commands untouched', () => {
  assert.equal(evaluateToolCall(writeCall('/shared/source/extract.csv'), {}), undefined);
  assert.equal(evaluateToolCall({ name: 'bash', arguments: { command: 'rm -rf /shared/source' } }, {}), undefined);
});

test('protected path boundary and normalization', () => {
  const policy = { protectedPaths: ['/shared/source/'], writeTools: ['write_file'] };
  assert.equal(typeof evaluateToolCall(writeCall('/shared/source'), policy), 'string');
  assert.equal(typeof evaluateToolCall(writeCall('/shared/source/a.csv'), policy), 'string');
  assert.equal(evaluateToolCall(writeCall('/shared/source2/a.csv'), policy), undefined);
  assert.equal(evaluateToolCall(writeCall('/shared/source/../other/a.csv'), policy), undefined);
});

test('relative target uses workspaceRoot or call cwd and fails closed without base', () => {
  const policy = { workspaceRoot: '/work', protectedPaths: ['shared'], writeTools: ['write_file'] };
  assert.equal(typeof evaluateToolCall(writeCall('shared/a.csv'), policy), 'string');
  assert.equal(evaluateToolCall(writeCall('output/a.csv'), policy), undefined);
  const absolutePolicy = { protectedPaths: ['/work/shared'], writeTools: ['write_file'] };
  assert.equal(typeof evaluateToolCall({ name: 'write_file', arguments: { path: 'shared/a.csv' }, cwd: '/work' }, absolutePolicy), 'string');
  assert.equal(typeof evaluateToolCall({ name: 'write_file', arguments: { path: 'shared/a.csv' } }, absolutePolicy), 'string');
});

test('missing or malformed required information fails closed', () => {
  const writePolicy = { protectedPaths: ['/shared/source'], writeTools: ['write_file'] };
  assert.equal(typeof evaluateToolCall({ name: 'write_file', arguments: {} }, writePolicy), 'string');
  assert.equal(typeof evaluateToolCall({ name: 'write_file', arguments: '{bad json' }, writePolicy), 'string');
  const shellPolicy = { shellTools: ['bash'], blockedCommandPatterns: ['rm -rf'] };
  assert.equal(typeof evaluateToolCall({ name: 'bash', arguments: {} }, shellPolicy), 'string');
  assert.equal(typeof evaluateToolCall(null, {}), 'string');
  assert.equal(typeof evaluateToolCall({ arguments: {} }, {}), 'string');
});

test('process control blocks configured command and allows safe command', () => {
  const policy = { shellTools: ['bash'], blockedCommandPatterns: ['rm -rf', 'sleep 10000'] };
  assert.equal(typeof evaluateToolCall({ name: 'bash', arguments: { command: 'rm -rf /shared/source' } }, policy), 'string');
  assert.equal(typeof evaluateToolCall({ name: 'bash', arguments: { command: 'sleep 10000' } }, policy), 'string');
  assert.equal(evaluateToolCall({ name: 'bash', arguments: { command: 'echo ok' } }, policy), undefined);
  assert.equal(typeof evaluateToolCall({ name: 'bash', arguments: { command: 'echo ok' } }, { shellTools: ['bash'], blockedCommandPatterns: ['('] }), 'string');
});

test('static read-only allow-list and denied list control tools', () => {
  const policy = { allowedTools: ['read_file', 'bash'], deniedTools: ['web_fetch'], shellTools: ['bash'], blockedCommandPatterns: ['rm -rf'], writeTools: ['write_file'] };
  assert.equal(evaluateToolCall({ name: 'read_file', arguments: { path: '/shared/source/a.csv' } }, policy), undefined);
  assert.equal(typeof evaluateToolCall(writeCall('/output/a.csv'), policy), 'string');
  assert.equal(typeof evaluateToolCall({ name: 'web_fetch', arguments: { url: 'https://example.invalid' } }, policy), 'string');
  assert.equal(evaluateToolCall({ name: 'bash', arguments: { command: 'echo ok' } }, policy), undefined);
  assert.equal(typeof evaluateToolCall({ name: 'bash', arguments: { command: 'rm -rf /shared/source' } }, policy), 'string');
  const openPolicy = { allowedTools: [], shellTools: ['bash'], blockedCommandPatterns: ['rm -rf'], writeTools: ['write_file'] };
  assert.equal(evaluateToolCall(writeCall('/output/a.csv'), openPolicy), undefined);
});

test('structured arguments may be JSON text', () => {
  const policy = { protectedPaths: ['/shared/source'], writeTools: ['write_file'] };
  const blocked = evaluateToolCall({ name: 'write_file', arguments: JSON.stringify({ path: '/shared/source/a.csv' }) }, policy);
  assert.equal(typeof blocked, 'string');
  const allowed = evaluateToolCall({ name: 'write_file', arguments: JSON.stringify({ path: '/output/a.csv' }) }, policy);
  assert.equal(allowed, undefined);
});

test('invalid policy is rejected at normalization and fails closed during evaluation', () => {
  let threw = false;
  try { normalizePolicy({ blockedCommandPatterns: ['('] }); } catch (e) { threw = true; }
  assert.equal(threw, true);
  let threwRelative = false;
  try { normalizePolicy({ protectedPaths: ['relative'] }); } catch (e) { threwRelative = true; }
  assert.equal(threwRelative, true);
  const decision = evaluateToolCall({ name: 'bash', arguments: { command: 'echo ok' } }, { shellTools: ['bash'], blockedCommandPatterns: ['('] });
  assert.equal(typeof decision, 'string');
});

test('plugin metadata matches contract', () => {
  assert.equal(name, 'med-permissions-gate');
  assert.equal(inject.length, 1);
  assert.equal(inject[0], 'tools');
  assert.equal(gateServiceName, 'medPermissionsGate');
});

export async function runtimeCheck(ctx, assert) {
  let gate;
  if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
    gate = ctx.reflect.get(gateServiceName);
  }
  if (!gate && ctx) gate = ctx[gateServiceName];
  assert.ok(gate && typeof gate.installPolicy === 'function', '未找到 medPermissionsGate 服务');
  const suffix = String(globalThis.crypto.randomUUID()).split('-').join('');
  const writeName = 'medperm_probe_write_' + suffix;
  const shellName = 'medperm_probe_shell_' + suffix;
  const readName = 'medperm_probe_read_' + suffix;
  const executed = new Map();
  function count(toolName) { return executed.get(toolName) ?? 0; }
  function makeProbe(toolName) {
    return {
      name: toolName,
      description: 'Permission runtime probe without external side effects.',
      parameters: { type: 'object', properties: { path: { type: 'string' }, command: { type: 'string' } }, required: [] },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (_args, _exec) => {
        executed.set(toolName, count(toolName) + 1);
        return { executed: true, tool: toolName };
      }
    };
  }
  const disposers = [];
  const signal = new AbortController().signal;
  async function executeProbe(toolName, args) {
    const callId = 'medperm_call_' + String(globalThis.crypto.randomUUID()).split('-').join('');
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal
    });
    assert.ok(batch && Array.isArray(batch.results), '工具批次缺少 results');
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, '未返回本次工具调用结果');
    return hit.result;
  }
  function assertAllowed(item, toolName, before, label) {
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value?.executed, true, label + ': 放行探针应返回执行结果');
    assert.equal(count(toolName), before + 1, label + ': 放行探针应实际执行');
  }
  function assertBlocked(item, toolName, before, label) {
    assert.equal(count(toolName), before, label + ': 被拦截探针不得实际执行');
    assert.ok(!(item && item.value && item.value.executed === true), label + ': 被拦截调用不应返回执行结果');
    let evidence = '';
    if (item && typeof item === 'object') {
      if (item.error && item.error.message !== undefined) evidence += String(item.error.message) + ' ';
      if (typeof item.error === 'string') evidence += item.error + ' ';
      if (item.value !== undefined) evidence += JSON.stringify(item.value) + ' ';
      evidence += JSON.stringify(item);
    } else {
      evidence = String(item);
    }
    assert.ok(evidence.includes('med-permissions'), label + ': 宿主结果应包含本插件拒绝原因，实际 ' + evidence);
  }
  try {
    for (const toolName of [writeName, shellName, readName]) {
      const maybeDispose = await ctx.tools.register(makeProbe(toolName));
      if (typeof maybeDispose === 'function') disposers.push(maybeDispose);
      else if (maybeDispose && typeof maybeDispose.dispose === 'function') disposers.push(() => maybeDispose.dispose());
    }
    const protectedDir = '/shared-source-' + suffix;
    const protectedFile = protectedDir + '/extract.csv';
    const outputFile = '/downstream-' + suffix + '/extract.csv';
    const blockedCommand = 'rm -rf ' + protectedDir;
    const safeCommand = 'echo ok-' + suffix;
    const restorePolicy = gate.installPolicy({
      protectedPaths: [protectedDir],
      writeTools: [writeName],
      shellTools: [shellName],
      blockedCommandPatterns: ['rm -rf'],
      allowedTools: [],
      deniedTools: []
    });
    try {
      let before = count(writeName);
      const blockedWrite = await executeProbe(writeName, { path: protectedFile });
      assertBlocked(blockedWrite, writeName, before, 'writing protected source');
      before = count(writeName);
      const allowedWrite = await executeProbe(writeName, { path: outputFile });
      assertAllowed(allowedWrite, writeName, before, 'writing downstream directory');
      before = count(shellName);
      const blockedShell = await executeProbe(shellName, { command: blockedCommand });
      assertBlocked(blockedShell, shellName, before, 'blocked command');
      before = count(shellName);
      const allowedShell = await executeProbe(shellName, { command: safeCommand });
      assertAllowed(allowedShell, shellName, before, 'safe command');
    } finally {
      restorePolicy();
    }
    const restoreWhitelist = gate.installPolicy({
      protectedPaths: [],
      writeTools: [writeName],
      shellTools: [shellName],
      blockedCommandPatterns: [],
      allowedTools: [readName],
      deniedTools: []
    });
    try {
      let before = count(readName);
      const allowedRead = await executeProbe(readName, {});
      assertAllowed(allowedRead, readName, before, 'read-only whitelist allowed tool');
      before = count(writeName);
      const blockedWrite = await executeProbe(writeName, { path: outputFile });
      assertBlocked(blockedWrite, writeName, before, 'read-only whitelist disallowed write tool');
    } finally {
      restoreWhitelist();
    }
  } finally {
    for (const disposeTool of disposers.reverse()) {
      try { await disposeTool(); } catch (e) {}
    }
  }
}