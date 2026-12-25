// LOCKED: false
import { test } from 'node:test';import assert from 'node:assert';import { apply, name, inject, loadPolicy, authoriseRequest, isGuarded, normalizeToolName, DEFAULT_CONFIG } from './index.mjs';
test('positive', () => {
  const policy = loadPolicy({});
  assert.equal(isGuarded('sdc.adapter.setOperation', policy), true);
  const deny = authoriseRequest({ operation: 'ActivateOperation', mode: 'discovery', deviceId: 'd1' });
  assert.equal(deny.allowed, false);
  const deny2 = authoriseRequest({ operation: 'SetService', mode: 'discovery' });
  assert.equal(deny2.allowed, false);
  assert.ok(/rejected|deny|fail/i.test(deny2.reason));
  assert.throws(() => loadPolicy({ writeEnabled: true }));
  assert.throws(() => loadPolicy({ mode: 'workspace-write' }));
});
test('negative', () => {
  const policy = loadPolicy({});
  const allow = authoriseRequest({ operation: 'discovery', mode: 'discovery', deviceId: 'd1' });
  assert.equal(allow.allowed, true);
  const allow2 = authoriseRequest({ operation: 'snapshot', mode: 'snapshot' });
  assert.equal(allow2.allowed, true);
  assert.equal(isGuarded('sdc.adapter.readOnlyOtherTool', policy), false);
  assert.equal(isGuarded('', policy), true);
  assert.equal(authoriseRequest({}).allowed, false);
  assert.equal(normalizeToolName('  SDC.Adapter.SetOperation '), 'sdc.adapter.setoperation');
});
test('positive-refusal-shape', () => {
  const r = authoriseRequest({ operation: 'SetService', mode: 'discovery' });
  assert.deepEqual(r.tool, 'sdc.adapter.setOperation');
  assert.equal(r.allowed, false);
});
test('negative-shape-mode', () => {
  const r = authoriseRequest({ operation: 'measurements.discovery', mode: 'discovery' });
  assert.equal(r.allowed, true);
});
export async function runtimeCheck(ctx, assert) {
  const tag = 'rc-' + globalThis.crypto.randomUUID();
  const runTool = async (id, toolName, args) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    });
    const results = batch && batch.results;
    assert.ok(Array.isArray(results), 'tool batch results present');
    const hit = results.find((r) => r && r.callId === id);
    assert.ok(hit, 'tool result present for ' + id);
    const item = hit.result;
    assert.ok(item && typeof item === 'object', 'tool result item present for ' + id);
    return item;
  };
  const errorText = (item) => {
    const e = item && item.error;
    if (!e) return '';
    return typeof e === 'string' ? e : (typeof e.message === 'string' ? e.message : JSON.stringify(e));
  };
  const valueOf = (item) => item && item.value !== undefined ? item.value : item;
  const svc = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('medGate.sdc') : null;
  const statsOf = () => (svc && typeof svc.stats === 'function') ? svc.stats() : null;
  const st0 = statsOf();
  const denyItem = await runTool(tag + '-deny', 'sdc.adapter.setOperation', { operation: 'SetService', mode: 'discovery', deviceId: tag });
  if (denyItem.isError === true) {
    const msg = errorText(denyItem);
    assert.ok(/den|reject|fail/i.test(msg), 'write request rejected before dispatch: ' + msg);
  } else {
    assert.equal(denyItem.isError, false, errorText(denyItem));
    const dv = valueOf(denyItem);
    assert.equal(dv.allowed, false, 'write request must be rejected before dispatch');
    assert.ok(dv.dispatched !== true && dv.dispatched !== true, 'no dispatch');
  }
  const st1 = statsOf();
  if (st0 && st1) {
    assert.ok(st1.attempts >= st0.attempts + 1, 'attempts counted for denied write');
    assert.ok(st1.denied >= st0.denied + 1, 'denied counted for denied write');
    assert.equal(st1.executions, st0.executions, 'denied write must not increment execution count');
  }
  const allowItem = await runTool(tag + '-allow', 'sdc.adapter.setOperation', { operation: 'discovery', mode: 'discovery', deviceId: tag });
  assert.equal(allowItem.isError, false, errorText(allowItem));
  const av = valueOf(allowItem);
  assert.ok(av !== undefined && av !== null, 'allow path returned a result');
  const st2 = statsOf();
  if (st1 && st2) {
    assert.ok(st2.attempts >= st1.attempts + 1, 'attempts counted for allowed discovery');
    assert.ok(st2.executions >= st1.executions + 1, 'allowed discovery increments execution path');
  }
  const dryItem = await runTool(tag + '-dry', 'medGate.sdc.dryRun', { operation: 'ActivateOperation', mode: 'discovery', deviceId: tag });
  assert.equal(dryItem.isError, false, errorText(dryItem));
  const dryValue = valueOf(dryItem);
  assert.equal(dryValue.allowed, false, 'dry-run refuses write attempt');
  assert.ok(dryValue.dispatched !== true && dryValue.dispatched !== true, 'dry-run never dispatches');
  const st3 = statsOf();
  if (st2 && st3) {
    assert.equal(st3.executions, st2.executions, 'dry-run never increments execution count');
  }
}
