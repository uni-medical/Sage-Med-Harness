// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SELF_CONSISTENCY_STAGES,
  SERVICE_NAME,
  TOOL_NAME,
  selectExecutionMode,
  executeStageControl
} from './index.mjs';

const globalObject = globalThis;
if (!globalObject.crypto || typeof globalObject.crypto.randomUUID !== 'function') {
  let localId = 0;
  globalObject.crypto = { randomUUID: () => 'local-' + String(++localId) };
}

const supportedStage = SELF_CONSISTENCY_STAGES[0];

test('positive', async () => {
  let workerCalls = 0;
  let resolveCalls = 0;
  const inputs = [];
  const runIds = [];
  const res = await executeStageControl({
    stage: supportedStage,
    switchConfig: true,
    stageInput: { note: 'synthetic-a' },
    coherenceRule: 'caller rule: majority for discrete categories, otherwise most coherent extraction'
  }, {
    worker: async (input, meta) => {
      workerCalls += 1;
      assert.equal(input.changed, undefined, 'worker must receive a fresh copy of stageInput');
      inputs.push({ ...input });
      runIds.push(meta.runId);
      input.changed = true;
      return { fromRun: meta.index };
    },
    resolve: async ({ stage, coherenceRule, candidates }) => {
      resolveCalls += 1;
      assert.equal(stage, supportedStage);
      assert.ok(coherenceRule.length > 0);
      return { resolved: true, order: candidates.map((item) => item.index) };
    }
  });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'self-consistency');
  assert.equal(workerCalls, 3);
  assert.equal(resolveCalls, 1);
  assert.equal(inputs.length, 3);
  for (const input of inputs) assert.deepEqual(input, { note: 'synthetic-a' });
  assert.equal(new Set(runIds).size, 3);
  assert.equal(res.trace.filter((event) => event.type === 'stage-call/start').length, 3);
  assert.equal(res.trace.filter((event) => event.type === 'resolution/start').length, 1);
  assert.deepEqual(res.result, { resolved: true, order: [0, 1, 2] });
});

test('negative', async () => {
  let workerCalls = 0;
  let resolveCalls = 0;
  const res = await executeStageControl({
    stage: supportedStage,
    switchConfig: false,
    stageInput: { note: 'synthetic-b' },
    coherenceRule: 'unused in single mode'
  }, {
    worker: async (input, meta) => {
      workerCalls += 1;
      return { directRun: meta.index };
    },
    resolve: async () => {
      resolveCalls += 1;
      return { mustNotAppear: true };
    }
  });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'single-inference');
  assert.equal(workerCalls, 1);
  assert.equal(resolveCalls, 0);
  assert.deepEqual(res.result, { directRun: 0 });
  assert.equal(res.trace.filter((event) => event.type === 'stage-call/start').length, 1);
  assert.equal(res.trace.filter((event) => event.type === 'resolution/start').length, 0);
});

test('non-applicable-stage-remains-single', async () => {
  let workerCalls = 0;
  let resolveCalls = 0;
  const res = await executeStageControl({
    stage: 'other-stage',
    switchConfig: true,
    stageInput: { note: 'synthetic-c' }
  }, {
    worker: async () => {
      workerCalls += 1;
      return { single: true };
    },
    resolve: async () => {
      resolveCalls += 1;
      return { mustNotAppear: true };
    }
  });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'single-inference');
  assert.equal(workerCalls, 1);
  assert.equal(resolveCalls, 0);
  assert.deepEqual(res.result, { single: true });
});

test('missing-enabled-configuration-stops', async () => {
  let workerCalls = 0;
  const res = await executeStageControl({
    stage: supportedStage,
    switchConfig: true,
    stageInput: { note: 'synthetic-d' }
  }, {
    worker: async () => {
      workerCalls += 1;
      return { notUsed: true };
    }
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'missing_configuration');
  assert.deepEqual(res.missing, ['coherenceRule', 'resolve']);
  assert.equal(workerCalls, 0);
});

test('worker-failure-invokes-no-resolution', async () => {
  let workerCalls = 0;
  let resolveCalls = 0;
  const res = await executeStageControl({
    stage: supportedStage,
    switchConfig: true,
    stageInput: { note: 'synthetic-e' },
    coherenceRule: 'caller rule'
  }, {
    worker: async (input, meta) => {
      workerCalls += 1;
      if (meta.index === 1) throw new Error('synthetic worker failure');
      return { run: meta.index };
    },
    resolve: async () => {
      resolveCalls += 1;
      return { notUsed: true };
    }
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'stage_call_failed');
  assert.equal(workerCalls, 3);
  assert.equal(resolveCalls, 0);
  assert.equal(res.badResults.length, 1);
  assert.equal(res.badResults[0].index, 1);
});

test('invalid-configuration-types-are-rejected', async () => {
  assert.throws(() => selectExecutionMode(supportedStage, 'true'), TypeError);
  assert.equal(selectExecutionMode(supportedStage, true).mode, 'self-consistency');
  assert.equal(selectExecutionMode(supportedStage, false).mode, 'single-inference');
  assert.equal(selectExecutionMode('other-stage', true).mode, 'single-inference');
  let caught = false;
  try {
    await executeStageControl({ stage: supportedStage, switchConfig: true, stageInput: null }, {
      worker: async () => ({ ok: true }),
      resolve: async () => ({ ok: true })
    });
  } catch (error) {
    caught = error instanceof TypeError;
  }
  assert.equal(caught, true);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'service ' + SERVICE_NAME + ' is not registered');
  assert.equal(typeof service.registerHandler, 'function');
  assert.equal(typeof service.unregisterHandler, 'function');
  assert.equal(typeof service.runStage, 'function');
  const stage = SELF_CONSISTENCY_STAGES[0];
  const handlerId = 'rc-' + globalThis.crypto.randomUUID();
  let workerCalls = 0;
  let resolveCalls = 0;
  service.registerHandler({
    handlerId,
    stage,
    worker: async (input, meta) => {
      workerCalls += 1;
      return { runIndex: meta.index, seenMode: meta.mode, seenInput: input };
    },
    resolve: async ({ candidates }) => {
      resolveCalls += 1;
      return { resolved: true, order: candidates.map((item) => item.index) };
    }
  });
  try {
    const callId = 'rc-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: TOOL_NAME,
        arguments: JSON.stringify({
          handlerId,
          stage,
          switchConfig: true,
          stageInput: { probe: 'synthetic-runtime-check' },
          coherenceRule: 'caller rule: majority for discrete categories, otherwise most coherent extraction'
        })
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    const value = item.value;
    assert.equal(value.ok, true, value.reason);
    assert.equal(value.mode, 'self-consistency');
    assert.equal(workerCalls, 3);
    assert.equal(resolveCalls, 1);
    assert.equal(value.trace.filter((event) => event.type === 'stage-call/start').length, 3);
    assert.equal(value.trace.filter((event) => event.type === 'resolution/start').length, 1);
    assert.deepEqual(value.result, { resolved: true, order: [0, 1, 2] });
    workerCalls = 0;
    resolveCalls = 0;
    const callId2 = 'rc-' + globalThis.crypto.randomUUID();
    const batch2 = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId2,
        name: TOOL_NAME,
        arguments: JSON.stringify({
          handlerId,
          stage,
          switchConfig: false,
          stageInput: { probe: 'synthetic-runtime-check' },
          coherenceRule: 'caller rule: majority for discrete categories, otherwise most coherent extraction'
        })
      }],
      signal: new AbortController().signal
    });
    const hit2 = batch2.results.find((entry) => entry.callId === callId2);
    assert.ok(hit2);
    const item2 = hit2.result;
    assert.equal(item2.isError, false, item2.error?.message);
    const value2 = item2.value;
    assert.equal(value2.ok, true, value2.reason);
    assert.equal(value2.mode, 'single-inference');
    assert.equal(workerCalls, 1);
    assert.equal(resolveCalls, 0);
    assert.equal(value2.trace.filter((event) => event.type === 'stage-call/start').length, 1);
    assert.equal(value2.trace.filter((event) => event.type === 'resolution/start').length, 0);
    assert.equal(value2.result.runIndex, 0);
    assert.equal(value2.result.seenMode, 'single-inference');
  } finally {
    service.unregisterHandler({ handlerId, stage });
  }
}