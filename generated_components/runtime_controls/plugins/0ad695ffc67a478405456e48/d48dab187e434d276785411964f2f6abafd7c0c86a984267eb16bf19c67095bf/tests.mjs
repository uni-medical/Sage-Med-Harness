// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, apply, evaluateGate, normalizeGraph, parseToolArguments } from './index.mjs';

const SYNTHETIC_GRAPH = {
  nodes: [
    { id: 'n1', type: 'start_block', text: 'synthetic start' },
    { id: 'n2', type: 'end_block', text: 'synthetic end' }
  ],
  edges: [{ source: 'n1', target: 'n2' }]
};

test('plugin interface', () => {
  assert.equal(name, 'med-schema-validation-gate');
  assert.deepEqual(inject, ['tools']);
  assert.equal(typeof apply, 'function');
});

test('positive', () => {
  const allowed = evaluateGate({ gateEnabled: true, validationPassed: true, graph: SYNTHETIC_GRAPH });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.gated, true);
  assert.equal(allowed.phase, 'downstream-admitted');
  assert.deepEqual(allowed.graph, SYNTHETIC_GRAPH);
  assert.equal(allowed.errorType, undefined);

  const blocked = evaluateGate({ gateEnabled: true, validationPassed: false, graph: SYNTHETIC_GRAPH });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.gated, true);
  assert.equal(blocked.errorType, 'ValidationError');
  assert.equal(blocked.phase, 'validation-terminated');
  assert.ok(blocked.reason.includes('ValidationError'));
});

test('negative', () => {
  const bypassed = evaluateGate({ gateEnabled: false, validationPassed: false, graph: SYNTHETIC_GRAPH });
  assert.equal(bypassed.allowed, true);
  assert.equal(bypassed.gated, false);
  assert.equal(bypassed.phase, 'gate-disabled-pass-through');
  assert.deepEqual(bypassed.graph, SYNTHETIC_GRAPH);
  assert.equal(bypassed.errorType, undefined);
  assert.equal(bypassed.reason, undefined);

  const noJudgement = evaluateGate({ gateEnabled: false, validationPassed: undefined, graph: null });
  assert.equal(noJudgement.allowed, true);
  assert.equal(noJudgement.errorType, undefined);
});

test('missing control state fails closed', () => {
  const result = evaluateGate({ gateEnabled: null, validationPassed: true, graph: SYNTHETIC_GRAPH });
  assert.equal(result.allowed, false);
  assert.equal(result.errorType, 'GateConfigurationError');
  assert.ok(result.reason.includes('gateEnabled'));
});

test('enabled gate rejects missing validation or graph', () => {
  const noValidation = evaluateGate({ gateEnabled: true, graph: SYNTHETIC_GRAPH });
  assert.equal(noValidation.allowed, false);
  assert.equal(noValidation.errorType, 'ValidationError');
  const noGraph = evaluateGate({ gateEnabled: true, validationPassed: true, graph: null });
  assert.equal(noGraph.allowed, false);
  assert.equal(noGraph.errorType, 'ValidationError');
});

test('serialized graph and tool argument normalization', () => {
  const serialized = JSON.stringify(SYNTHETIC_GRAPH);
  const normalized = normalizeGraph(serialized);
  assert.equal(normalized.ok, true);
  assert.deepEqual(normalized.value, SYNTHETIC_GRAPH);
  const admitted = evaluateGate({ gateEnabled: true, validationPassed: true, graph: serialized });
  assert.equal(admitted.allowed, true);
  assert.deepEqual(admitted.graph, SYNTHETIC_GRAPH);
  assert.equal(normalizeGraph('not-json').ok, false);
  assert.equal(normalizeGraph([]).ok, false);
  const args = parseToolArguments(JSON.stringify({ gateEnabled: true }));
  assert.equal(args.gateEnabled, true);
  assert.equal(parseToolArguments('[]'), null);
});

export async function runtimeCheck(ctx, assert) {
  const callTool = async (toolName, args) => {
    const callId = `medGateRt-${globalThis.crypto.randomUUID()}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(entry => entry.callId === callId);
    assert.ok(hit, `missing result for ${toolName}`);
    return hit.result;
  };

  const graph = {
    nodes: [{ id: 'rt-1', type: 'start_block', text: 'synthetic gate probe' }],
    edges: []
  };

  try {
    const on = await callTool('medSchemaGateControl', { gateEnabled: true });
    assert.equal(on.isError, false, on.error?.message);
    assert.equal(on.value.gateEnabled, true);

    const admitted = await callTool('medSchemaGateEnterDownstream', { graph, validationPassed: true });
    assert.equal(admitted.isError, false, admitted.error?.message);
    assert.equal(admitted.value.phase, 'downstream-entered');
    assert.equal(admitted.value.gated, true);
    assert.deepEqual(admitted.value.permittedGraph, graph);

    const blocked = await callTool('medSchemaGateEnterDownstream', { graph, validationPassed: false });
    assert.equal(blocked.isError, true);
    const blockedMessage = blocked.error?.message ?? blocked.error ?? '';
    assert.ok(String(blockedMessage).includes('ValidationError'), `expected ValidationError, got: ${String(blockedMessage)}`);

    const off = await callTool('medSchemaGateControl', { gateEnabled: false });
    assert.equal(off.isError, false, off.error?.message);
    assert.equal(off.value.gateEnabled, false);

    const bypassed = await callTool('medSchemaGateEnterDownstream', { graph, validationPassed: false });
    assert.equal(bypassed.isError, false, bypassed.error?.message);
    assert.equal(bypassed.value.phase, 'downstream-entered');
    assert.equal(bypassed.value.gated, false);
    assert.deepEqual(bypassed.value.permittedGraph, graph);
  } finally {
    try {
      const cleanupId = `medGateRtCleanup-${globalThis.crypto.randomUUID()}`;
      await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: cleanupId, name: 'medSchemaGateControl', arguments: JSON.stringify({ gateEnabled: false }) }],
        signal: new AbortController().signal
      });
    } catch (cleanupError) {}
  }
}
