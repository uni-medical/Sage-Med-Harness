// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateGraphExecution, createGuard } from './index.mjs';

test('positive', () => {
  const graphState = {
    targetNodeId: 'ase_output',
    nodes: {
      ase_output: { inputs: ['epinephrine_dose'], status: 'ok' },
      epinephrine_dose: { inputs: ['dose_record'], status: 'missing-input', missingInputs: ['dose_record'] }
    },
    result: { ase: 'should-not-appear' }
  };
  const errorEvent = {
    nodeId: 'epinephrine_dose',
    message: 'dose_record missing',
    missingInputs: ['dose_record'],
    sourceChain: ['dose_record', 'epinephrine_dose']
  };
  const result = evaluateGraphExecution(graphState, errorEvent);
  assert.equal(result.ok, false);
  assert.equal(result.result, undefined);
  assert.equal(result.error.code, 'GRAPH_EXECUTION_ERROR');
  assert.equal(result.error.nodeId, 'epinephrine_dose');
  assert.equal(result.error.originNodeId, 'dose_record');
  assert.equal(result.error.message, 'dose_record missing');
  assert.deepEqual(result.error.missingInputs, ['dose_record']);
  assert.deepEqual(result.error.tracebackPath, ['ase_output', 'epinephrine_dose', 'dose_record']);
});

test('negative', () => {
  const graphState = {
    targetNodeId: 'ase_output',
    nodes: {
      ase_output: { inputs: ['epinephrine_dose'], status: 'ok' },
      epinephrine_dose: { inputs: [], status: 'ok' }
    },
    result: { ase: 'normal-result' }
  };
  const result = evaluateGraphExecution(graphState, null);
  assert.equal(result.ok, true);
  assert.deepEqual(result.result, { ase: 'normal-result' });
  assert.equal(result.error, undefined);
});

test('inferred node error without errorEvent', () => {
  const graphState = {
    targetNodeId: 'out',
    nodes: {
      out: { inputs: ['mid'], status: 'ok' },
      mid: { inputs: ['leaf'], status: 'error', error: 'mid failed' },
      leaf: { inputs: [], status: 'ok' }
    }
  };
  const result = evaluateGraphExecution(graphState);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'GRAPH_EXECUTION_ERROR');
  assert.equal(result.error.message, 'mid failed');
  assert.equal(result.error.nodeId, 'mid');
  assert.equal(result.error.originNodeId, 'mid');
  assert.deepEqual(result.error.tracebackPath, ['out', 'mid']);
});

test('sourceChain from error node outward extends traceback', () => {
  const graphState = {
    targetNodeId: 'out',
    nodes: {
      out: { inputs: ['mid'], status: 'ok' },
      mid: { inputs: [], status: 'error' }
    }
  };
  const result = evaluateGraphExecution(graphState, { nodeId: 'mid', sourceChain: ['mid', 'root_cause'] });
  assert.equal(result.ok, false);
  assert.equal(result.error.originNodeId, 'root_cause');
  assert.deepEqual(result.error.tracebackPath, ['out', 'mid', 'root_cause']);
});

test('missing status uses input ids as missing inputs', () => {
  const graphState = {
    targetNodeId: 'out',
    nodes: {
      out: { inputs: ['need_value'], status: 'missing-input' }
    }
  };
  const result = evaluateGraphExecution(graphState);
  assert.equal(result.ok, false);
  assert.deepEqual(result.error.missingInputs, ['need_value']);
  assert.equal(result.error.originNodeId, 'out');
  assert.deepEqual(result.error.tracebackPath, ['out']);
});

test('invalid graph state and error event are failures not silent normal', () => {
  const invalidGraph = evaluateGraphExecution({ targetNodeId: 'out' }, null);
  assert.equal(invalidGraph.ok, false);
  assert.equal(invalidGraph.error.code, 'INVALID_GRAPH_STATE');
  assert.equal(invalidGraph.result, undefined);

  const invalidEvent = evaluateGraphExecution({
    targetNodeId: 'out',
    nodes: { out: { inputs: [], status: 'ok' } },
    result: 'normal'
  }, { message: 'bad' });
  assert.equal(invalidEvent.ok, false);
  assert.equal(invalidEvent.error.code, 'INVALID_ERROR_EVENT');
});

test('createGuard active false leaves normal result unchanged', () => {
  const disabled = createGuard({ active: false });
  const result = disabled.evaluate({
    targetNodeId: 'out',
    nodes: { out: { inputs: [], status: 'error', error: 'boom' } },
    result: 'from-normal-path'
  }, { nodeId: 'out' });
  assert.equal(result.ok, true);
  assert.equal(result.result, 'from-normal-path');
  assert.equal(result.error, undefined);

  const active = createGuard({ active: true });
  const blocked = active.evaluate({
    targetNodeId: 'out',
    nodes: { out: { inputs: [], status: 'error', error: 'boom' } }
  }, { nodeId: 'out' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'GRAPH_EXECUTION_ERROR');
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('errorPropagationTraceback');
  assert.ok(service && typeof service.evaluate === 'function', 'errorPropagationTraceback 服务未挂载');

  const ControllerCtor = typeof AbortController === 'function'
    ? AbortController
    : (typeof AbortController === 'function' ? AbortController : null);
  const signal = ControllerCtor ? new ControllerCtor().signal : undefined;

  async function callGuard(args) {
    const callId = `rc-${globalThis.crypto.randomUUID()}`;
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: 'errorPropagationTraceback',
        arguments: JSON.stringify(args)
      }],
      signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, '工具批次缺少返回项');
    const item = hit.result;
    assert.ok(item, '工具返回项为空');
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  const positive = await callGuard({
    graphState: {
      targetNodeId: 'ase_decision',
      nodes: {
        ase_decision: { inputs: ['dose_check'], status: 'ok' },
        dose_check: { inputs: ['missing_dose'], status: 'missing-input', missingInputs: ['missing_dose'] }
      },
      result: { decision: 'must-not-return' }
    },
    errorEvent: {
      nodeId: 'dose_check',
      message: 'missing dose input',
      missingInputs: ['missing_dose'],
      sourceChain: ['missing_dose', 'dose_check']
    }
  });
  assert.equal(positive.ok, false);
  assert.equal(positive.error.code, 'GRAPH_EXECUTION_ERROR');
  assert.equal(positive.error.nodeId, 'dose_check');
  assert.equal(positive.error.originNodeId, 'missing_dose');
  assert.deepEqual(positive.error.tracebackPath, ['ase_decision', 'dose_check', 'missing_dose']);
  assert.equal(positive.result, undefined);

  const inferred = await callGuard({
    graphState: {
      targetNodeId: 'out',
      nodes: {
        out: { inputs: ['mid'], status: 'ok' },
        mid: { inputs: ['leaf'], status: 'error', error: 'mid failed' },
        leaf: { inputs: [], status: 'ok' }
      }
    }
  });
  assert.equal(inferred.ok, false);
  assert.equal(inferred.error.originNodeId, 'mid');
  assert.equal(inferred.error.message, 'mid failed');
  assert.deepEqual(inferred.error.tracebackPath, ['out', 'mid']);

  const negative = await callGuard({
    graphState: {
      targetNodeId: 'ase_decision',
      nodes: {
        ase_decision: { inputs: ['dose_check'], status: 'ok' },
        dose_check: { inputs: [], status: 'ok' }
      },
      result: { decision: 'normal-result' }
    }
  });
  assert.equal(negative.ok, true);
  assert.deepEqual(negative.result, { decision: 'normal-result' });
  assert.equal(negative.error, undefined);
}
