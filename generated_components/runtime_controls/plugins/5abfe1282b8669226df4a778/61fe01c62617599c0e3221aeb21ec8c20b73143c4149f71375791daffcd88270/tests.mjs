// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizePolicy,
  decideDataRequest,
  createDataGate,
  installGuard
} from './index.mjs';

function stringifyJSON(value) {
  if (typeof JSON.stringify === 'function') return JSON.stringify(value);
  return JSON.stringify(value);
}

function localExecute(exec, context) {
  const args = exec.arguments;
  const cls = args.dataClass;
  if (cls === 'records') {
    const value = { kind: 'records', record: args.payload };
    context.push(value);
    return value;
  }
  if (cls === 'metadata') {
    const value = { kind: 'metadata', payload: args.payload };
    context.push(value);
    return value;
  }
  if (cls === 'aggregate') {
    const value = { kind: 'aggregate', payload: args.payload };
    context.push(value);
    return value;
  }
  const value = { kind: cls === undefined ? 'plain' : 'unknown', payload: args.payload };
  context.push(value);
  return value;
}

function makeLocalDispatcher(config) {
  let hook = null;
  const context = [];
  const installed = installGuard((register) => {
    hook = register;
    return () => {
      hook = null;
    };
  }, config);
  return {
    context,
    installed,
    dispatch(exec) {
      if (hook !== null) {
        const reason = hook(exec);
        if (reason !== undefined) return { blocked: true, reason };
      }
      return { blocked: false, value: localExecute(exec, context) };
    }
  };
}

test('unit: plugin exports', () => {
  assert.equal(name, 'tool-only-data-access');
  assert.equal(inject.includes('tools'), true);
  assert.equal(typeof apply, 'function');
});

test('positive', () => {
  const harness = makeLocalDispatcher({ allowedClasses: ['metadata', 'aggregate'] });
  const metadata = harness.dispatch({ name: 'data-source', arguments: { dataClass: 'metadata', payload: 'meta-1' } });
  assert.equal(metadata.blocked, false);
  assert.equal(metadata.value.kind, 'metadata');
  const aggregate = harness.dispatch({ name: 'data-source', arguments: { dataClass: 'aggregate', payload: 'agg-1' } });
  assert.equal(aggregate.blocked, false);
  assert.equal(aggregate.value.kind, 'aggregate');
  const records = harness.dispatch({ name: 'data-source', arguments: { dataClass: 'records', payload: 'secret-record' } });
  assert.equal(records.blocked, true);
  assert.ok(typeof records.reason === 'string' && records.reason.length > 0);
  assert.equal(records.reason.includes('secret-record'), false);
  assert.equal(harness.context.length, 2);
  assert.ok(harness.context.every((item) => item.kind !== 'records'));
  assert.equal(typeof harness.installed.dispose, 'function');
  harness.installed.dispose();
});

test('negative', () => {
  const harness = makeLocalDispatcher({ allowedClasses: ['metadata', 'aggregate'] });
  assert.equal(typeof harness.installed.dispose, 'function');
  harness.installed.dispose();
  const records = harness.dispatch({ name: 'data-source', arguments: { dataClass: 'records', payload: 'secret-record' } });
  assert.equal(records.blocked, false);
  assert.equal(records.value.kind, 'records');
  assert.equal(records.value.record, 'secret-record');
  assert.equal(harness.context.length, 1);
  assert.equal(harness.context[0].record, 'secret-record');
});

test('unit: decision allows only configured metadata and aggregate', () => {
  const config = {
    requestField: 'access',
    classTokens: { metadata: 'feature-meta', aggregate: ['aggregate-stats', 'stats'], records: 'patients' },
    allowedClasses: ['metadata', 'aggregate']
  };
  const gate = createDataGate(config);
  assert.equal(gate.check({ name: 'read', arguments: { access: 'feature-meta' } }).action, 'allow');
  assert.equal(gate.check({ name: 'read', arguments: { access: 'stats' } }).action, 'allow');
  assert.equal(gate.check({ name: 'read', arguments: { access: 'patients' } }).action, 'deny');
  assert.equal(gate.check({ name: 'read', arguments: { access: 'other' } }).action, 'deny');
  assert.equal(gate.check({ name: 'ordinary', arguments: { other: 'value' } }).action, 'allow');
});

test('unit: malformed arguments and invalid policy fail closed', () => {
  const gate = createDataGate({});
  assert.equal(gate.check({ name: 'read', arguments: stringifyJSON({ dataClass: 'metadata' }) }).action, 'allow');
  assert.equal(gate.check({ name: 'read', arguments: stringifyJSON({ dataClass: 'records' }) }).action, 'deny');
  assert.equal(gate.check({ name: 'read', arguments: '{broken-json' }).action, 'deny');
  assert.equal(gate.check({ name: 'read', arguments: { dataClass: 42 } }).action, 'deny');
  assert.equal(gate.check({ name: 'ordinary', arguments: {} }).action, 'allow');
  const bad = createDataGate({ allowedClasses: ['metadata', 'records'] });
  assert.ok(typeof bad.policy.error === 'string');
  assert.equal(bad.check({ name: 'ordinary', arguments: {} }).action, 'deny');
  const fromExport = decideDataRequest({ name: 'read', arguments: { dataClass: 'records' } }, {});
  assert.equal(fromExport.action, 'deny');
});

test('unit: capabilityTools and recordTools restrict tool names', () => {
  const gate = createDataGate({ capabilityTools: { metadata: ['meta-reader'], aggregate: ['stats-reader'] } });
  assert.equal(gate.check({ name: 'meta-reader', arguments: { dataClass: 'metadata' } }).action, 'allow');
  assert.equal(gate.check({ name: 'stats-reader', arguments: { dataClass: 'metadata' } }).action, 'deny');
  assert.equal(gate.check({ name: 'meta-reader', arguments: { dataClass: 'aggregate' } }).action, 'deny');
  assert.equal(gate.check({ name: 'stats-reader', arguments: { dataClass: 'aggregate' } }).action, 'allow');
  const rawGate = createDataGate({ recordTools: ['raw-exporter'] });
  assert.equal(rawGate.check({ name: 'raw-exporter', arguments: { id: 'synthetic' } }).action, 'deny');
  const normalized = normalizePolicy({ requestField: 'access', allowedClasses: ['metadata'] });
  assert.equal(normalized.error, null);
  assert.equal(normalized.requestField, 'access');
  assert.equal(normalized.allowedClasses.has('metadata'), true);
  assert.equal(normalized.allowedClasses.has('aggregate'), false);
  assert.equal(normalized.tokensByClass.get('records'), 'records');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.tools, 'tools service is not available');
  assert.ok(typeof ctx.tools.guard === 'function', 'ctx.tools.guard is not available');
  assert.ok(typeof ctx.tools.register === 'function', 'ctx.tools.register is not available');
  assert.ok(typeof ctx.tools.execute === 'function', 'ctx.tools.execute is not available');
  const unique = globalThis.crypto.randomUUID();
  const probeName = 'tool-only-data-access-p-' + unique;
  const metaNonce = 'metadata-' + unique;
  const aggNonce = 'aggregate-' + unique;
  const recordNonce = 'records-' + unique;
  const plainNonce = 'plain-' + unique;
  let disposeTool = null;
  try {
    disposeTool = ctx.tools.register({
      name: probeName,
      description: 'Synthetic data source used only by tool-only-data-access runtime verification.',
      parameters: {
        type: 'object',
        properties: {
          dataClass: { type: 'string', description: 'Synthetic request class.' },
          payload: { type: 'string', description: 'Synthetic payload for the probe.' }
        },
        required: []
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: stringifyJSON(value) }]
      },
      execute: async (args) => {
        const input = args && typeof args === 'object' ? args : {};
        if (input.dataClass === 'records') return { kind: 'records', record: recordNonce, payload: input.payload ?? null };
        if (input.dataClass === 'metadata') return { kind: 'metadata', features: ['synthetic-feature'], nonce: metaNonce, payload: input.payload ?? null };
        if (input.dataClass === 'aggregate') return { kind: 'aggregate', statistics: { syntheticMetric: 1 }, nonce: aggNonce, payload: input.payload ?? null };
        return { kind: 'plain', payload: input.payload ?? null, nonce: plainNonce };
      }
    });
    const runProbe = async (tag, input) => {
      const callId = unique + '-' + tag;
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: probeName, arguments: stringifyJSON(input) }],
        signal: new AbortController().signal
      });
      const hit = batch && Array.isArray(batch.results) ? batch.results.find((row) => row.callId === callId) : undefined;
      assert.ok(hit, 'probe tool result missing for ' + tag);
      return hit.result;
    };
    const metaItem = await runProbe('metadata', { dataClass: 'metadata', payload: metaNonce });
    assert.equal(metaItem.isError, false, metaItem.error?.message);
    assert.ok(metaItem.value && metaItem.value.kind === 'metadata', 'metadata read must be allowed and return feature metadata');
    assert.equal(metaItem.value?.nonce, metaNonce);
    const aggItem = await runProbe('aggregate', { dataClass: 'aggregate', payload: aggNonce });
    assert.equal(aggItem.isError, false, aggItem.error?.message);
    assert.ok(aggItem.value && aggItem.value.kind === 'aggregate', 'aggregate read must be allowed and return aggregate statistics');
    assert.equal(aggItem.value?.nonce, aggNonce);
    const rawItem = await runProbe('records', { dataClass: 'records', payload: recordNonce });
    const rawBlocked = rawItem.isError === true || (rawItem.value && rawItem.value.allowed === false);
    assert.ok(rawBlocked, 'record-level request must be blocked');
    assert.equal(stringifyJSON(rawItem).includes(recordNonce), false, 'record content must not be returned');
    const unknownItem = await runProbe('unknown', { dataClass: 'unknown-' + unique, payload: 'unknown-' + unique });
    const unknownBlocked = unknownItem.isError === true || (unknownItem.value && unknownItem.value.allowed === false);
    assert.ok(unknownBlocked, 'unknown data class must be blocked');
    const plainItem = await runProbe('plain', { payload: plainNonce });
    assert.equal(plainItem.isError, false, plainItem.error?.message);
    assert.ok(plainItem.value && plainItem.value.kind === 'plain', 'non-data tool call must remain unaffected');
    assert.equal(plainItem.value?.payload, plainNonce);
  } finally {
    if (typeof disposeTool === 'function') {
      try {
        disposeTool();
      } catch (error) {
        void error;
      }
    }
  }
}