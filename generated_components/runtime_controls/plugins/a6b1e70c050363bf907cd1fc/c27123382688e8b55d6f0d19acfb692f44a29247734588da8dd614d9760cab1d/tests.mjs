// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, apply, toolName, resolveDependencyPlan, orchestrate } from './index.mjs';

const definitions = {
  bmi: { tool: 'probeBmi', requires: ['weightKg', 'heightM'], outputs: ['bmi'] },
  dose: { tool: 'probeDose', requires: ['weightKg', 'bmi'], outputs: ['doseMg'] }
};

test('positive', async () => {
  const invoked = [];
  const result = await orchestrate({
    target: 'dose',
    definitions,
    caseState: { weightKg: 80, heightM: 2 },
    invoke: async (calculator, tool, args) => {
      invoked.push({ calculator, tool, args: { ...args } });
      if (calculator === 'bmi') {
        return { ok: true, value: { bmi: args.weightKg / (args.heightM * args.heightM) } };
      }
      return { ok: true, value: { doseMg: args.bmi * args.weightKg } };
    }
  });
  assert.equal(result.status, 'ok');
  assert.equal(result.hasDependencies, true);
  assert.equal(result.calls.length, 2);
  assert.equal(result.calls[0].calculator, 'bmi');
  assert.equal(result.calls[1].calculator, 'dose');
  assert.equal(result.calls[1].arguments.bmi, 20);
  assert.equal(result.targetOutput.doseMg, 1600);
  assert.equal(invoked.length, 2);
  assert.equal(invoked[0].calculator, 'bmi');
  assert.equal(invoked[1].calculator, 'dose');
});

test('negative', async () => {
  const invoked = [];
  const result = await orchestrate({
    target: 'dose',
    definitions,
    caseState: { weightKg: 80, heightM: 2, bmi: 22 },
    invoke: async (calculator, tool, args) => {
      invoked.push({ calculator, tool, args: { ...args } });
      if (calculator === 'bmi') {
        return { ok: true, value: { bmi: 20 } };
      }
      return { ok: true, value: { doseMg: args.bmi * args.weightKg } };
    }
  });
  assert.equal(result.status, 'ok');
  assert.equal(result.hasDependencies, false);
  assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0].calculator, 'dose');
  assert.equal(result.calls[0].arguments.bmi, 22);
  assert.equal(result.targetOutput.doseMg, 1760);
  assert.equal(invoked.length, 1);
  assert.equal(invoked[0].calculator, 'dose');
});

test('plugin metadata', () => {
  assert.equal(name, 'med-dependency-first-invocation');
  assert.equal(toolName, 'medDepFirstInvoke');
  assert.equal(Array.isArray(inject), true);
  assert.equal(inject.includes('tools'), true);
  assert.equal(typeof apply, 'function');
  assert.equal(typeof resolveDependencyPlan, 'function');
  assert.equal(typeof orchestrate, 'function');
});

test('multi-level dependency order', async () => {
  const defs = {
    c: { tool: 'toolC', requires: ['v'], outputs: ['x'] },
    b: { tool: 'toolB', requires: ['x'], outputs: ['y'] },
    a: { tool: 'toolA', requires: ['y'], outputs: ['z'] }
  };
  const result = await orchestrate({
    target: 'a',
    definitions: defs,
    caseState: { v: 2 },
    invoke: async (calculator, tool, args) => {
      if (calculator === 'c') return { ok: true, value: { x: args.v * 2 } };
      if (calculator === 'b') return { ok: true, value: { y: args.x * 2 } };
      return { ok: true, value: { z: args.y * 2 } };
    }
  });
  assert.equal(result.status, 'ok');
  assert.equal(result.calls.length, 3);
  assert.equal(result.calls[0].calculator, 'c');
  assert.equal(result.calls[1].calculator, 'b');
  assert.equal(result.calls[2].calculator, 'a');
  assert.equal(result.calls[1].arguments.x, 4);
  assert.equal(result.calls[2].arguments.y, 8);
  assert.equal(result.targetOutput.z, 16);
});

test('cycle detection blocks without invoking', async () => {
  const defs = {
    a: { tool: 'toolA', requires: ['b'], outputs: ['a'] },
    b: { tool: 'toolB', requires: ['a'], outputs: ['b'] }
  };
  let invoked = 0;
  const result = await orchestrate({
    target: 'a',
    definitions: defs,
    caseState: {},
    invoke: async () => {
      invoked += 1;
      return { ok: true, value: {} };
    }
  });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'dependency_cycle');
  assert.equal(result.cycle.length, 3);
  assert.equal(invoked, 0);
});

test('zero and false case values remain extractable', async () => {
  const defs = {
    target: { tool: 'toolTarget', requires: ['flag', 'count'], outputs: ['result'] }
  };
  const result = await orchestrate({
    target: 'target',
    definitions: defs,
    caseState: { flag: false, count: 0 },
    invoke: async (calculator, tool, args) => ({ ok: true, value: { result: args.flag === false && args.count === 0 } })
  });
  assert.equal(result.status, 'ok');
  assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0].arguments.flag, false);
  assert.equal(result.calls[0].arguments.count, 0);
  assert.equal(result.targetOutput.result, true);
});

test('missing input blocks parent call', async () => {
  let invoked = 0;
  const result = await orchestrate({
    target: 'target',
    definitions: { target: { tool: 'toolTarget', requires: ['x'], outputs: ['y'] } },
    caseState: {},
    invoke: async () => {
      invoked += 1;
      return { ok: true, value: {} };
    }
  });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'missing_input');
  assert.equal(invoked, 0);
});

test('ambiguous producer blocks', async () => {
  let invoked = 0;
  const result = await orchestrate({
    target: 'target',
    definitions: {
      target: { tool: 'toolTarget', requires: ['x'], outputs: ['y'] },
      c1: { tool: 'toolC1', requires: [], outputs: ['x'] },
      c2: { tool: 'toolC2', requires: [], outputs: ['x'] }
    },
    caseState: {},
    invoke: async () => {
      invoked += 1;
      return { ok: true, value: { x: 1 } };
    }
  });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'ambiguous_dependency');
  assert.equal(result.producers.length, 2);
  assert.equal(invoked, 0);
});

test('missing subcalculator output field blocks parent', async () => {
  const invoked = [];
  const result = await orchestrate({
    target: 'parent',
    definitions: {
      child: { tool: 'toolChild', requires: [], outputs: ['x'] },
      parent: { tool: 'toolParent', requires: ['x'], outputs: ['z'] }
    },
    caseState: {},
    invoke: async (calculator) => {
      invoked.push(calculator);
      if (calculator === 'child') return { ok: true, value: { y: 1 } };
      return { ok: true, value: { z: 2 } };
    }
  });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'invalid_subcalculator_output');
  assert.equal(invoked.length, 1);
  assert.equal(invoked[0], 'child');
});

export async function runtimeCheck(ctx, assert) {
  const suffix = globalThis.crypto.randomUUID().split('-').join('').slice(0, 12);
  const childTool = `medRuntimeProbeChild${suffix}`;
  const parentTool = `medRuntimeProbeParent${suffix}`;
  const childCalc = `medRuntimeChild${suffix}`;
  const parentCalc = `medRuntimeParent${suffix}`;
  const trace = [];

  ctx.tools.register({
    name: childTool,
    description: 'Synthetic subcalculator for dependency orchestration runtime check.',
    parameters: {
      type: 'object',
      properties: { weightKg: { type: 'number' }, heightM: { type: 'number' } },
      required: ['weightKg', 'heightM']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      trace.push({ tool: childTool, args: { ...args } });
      return { bmi: args.weightKg / (args.heightM * args.heightM) };
    }
  });

  ctx.tools.register({
    name: parentTool,
    description: 'Synthetic parent calculator for dependency orchestration runtime check.',
    parameters: {
      type: 'object',
      properties: { weightKg: { type: 'number' }, bmi: { type: 'number' } },
      required: ['weightKg', 'bmi']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      trace.push({ tool: parentTool, args: { ...args } });
      return { doseMg: args.bmi * args.weightKg };
    }
  });

  const defs = {
    [childCalc]: { tool: childTool, requires: ['weightKg', 'heightM'], outputs: ['bmi'] },
    [parentCalc]: { tool: parentTool, requires: ['weightKg', 'bmi'], outputs: ['doseMg'] }
  };

  const positiveCallId = globalThis.crypto.randomUUID();
  trace.length = 0;
  const positiveBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: positiveCallId,
      name: toolName,
      arguments: JSON.stringify({
        target: parentCalc,
        definitions: defs,
        caseState: { weightKg: 80, heightM: 2 }
      })
    }],
    signal: new AbortController().signal
  });
  const positiveHit = positiveBatch.results.find((item) => item.callId === positiveCallId);
  assert.ok(positiveHit);
  const positiveItem = positiveHit.result;
  assert.equal(positiveItem.isError, false, positiveItem.error?.message);
  assert.equal(positiveItem.value.status, 'ok');
  assert.equal(positiveItem.value.hasDependencies, true);
  assert.equal(positiveItem.value.calls.length, 2);
  assert.equal(positiveItem.value.calls[0].calculator, childCalc);
  assert.equal(positiveItem.value.calls[1].calculator, parentCalc);
  assert.equal(positiveItem.value.calls[1].arguments.bmi, 20);
  assert.equal(positiveItem.value.targetOutput.doseMg, 1600);
  assert.equal(trace.length, 2);
  assert.equal(trace[0].tool, childTool);
  assert.equal(trace[1].tool, parentTool);
  assert.equal(trace[1].args.bmi, 20);

  const negativeCallId = globalThis.crypto.randomUUID();
  trace.length = 0;
  const negativeBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: negativeCallId,
      name: toolName,
      arguments: JSON.stringify({
        target: parentCalc,
        definitions: defs,
        caseState: { weightKg: 80, heightM: 2, bmi: 22 }
      })
    }],
    signal: new AbortController().signal
  });
  const negativeHit = negativeBatch.results.find((item) => item.callId === negativeCallId);
  assert.ok(negativeHit);
  const negativeItem = negativeHit.result;
  assert.equal(negativeItem.isError, false, negativeItem.error?.message);
  assert.equal(negativeItem.value.status, 'ok');
  assert.equal(negativeItem.value.hasDependencies, false);
  assert.equal(negativeItem.value.calls.length, 1);
  assert.equal(negativeItem.value.calls[0].calculator, parentCalc);
  assert.equal(negativeItem.value.calls[0].arguments.bmi, 22);
  assert.equal(negativeItem.value.targetOutput.doseMg, 1760);
  assert.equal(trace.length, 1);
  assert.equal(trace[0].tool, parentTool);
  assert.equal(trace[0].args.bmi, 22);
}
