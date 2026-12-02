// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  concatModalities,
  normalizePipelineSpec,
  planStages,
  resolveContradictions,
} from './index.mjs';

function makeCtx() {
  const provided = new Map();
  const tools = [];
  return {
    ctx: {
      provide: (serviceName, service) => { provided.set(serviceName, service); },
      effect: () => {},
      tools: {
        register: (definition) => {
          tools.push(definition);
          return () => {};
        },
      },
    },
    provided,
    tools,
  };
}

function simpleResolver(calls) {
  return (agentName, stage) => {
    if (agentName === 'agg' && stage === 'aggregator') {
      return async (merged) => {
        calls.push('agg');
        return `AGG<${merged}>`;
      };
    }
    if (agentName === 'pred' && stage === 'predictor') {
      return async (aggregated) => {
        calls.push('pred');
        return `PRED<${aggregated}>`;
      };
    }
    return undefined;
  };
}

test('exports name and inject', () => {
  assert.equal(name, 'moma-sequential-pipeline');
  assert.deepEqual(inject, ['agents', 'tools']);
});

test('concatModalities preserves order and skips empty', () => {
  const out = concatModalities('note', ['img', '', 'lab']);
  assert.equal(out, 'note\n\nimg\n\nlab');
});

test('concatModalities rejects non-string original', () => {
  assert.throws(() => concatModalities('', []), TypeError);
  assert.throws(() => concatModalities(null, []), TypeError);
});

test('concatModalities rejects non-string summary', () => {
  assert.throws(() => concatModalities('note', [42]), TypeError);
});

test('normalizePipelineSpec rejects duplicates', () => {
  assert.throws(
    () => normalizePipelineSpec({
      specialists: [
        { modality: 'img', agent: 'a' },
        { modality: 'img', agent: 'b' },
      ],
      aggregator: 'agg',
      predictor: 'pred',
    }),
    /duplicate/,
  );
});

test('normalizePipelineSpec requires aggregator and predictor', () => {
  assert.throws(() => normalizePipelineSpec({ specialists: [] }), TypeError);
});

test('planStages orders specialists then aggregator then predictor', () => {
  const stages = planStages(
    {
      specialists: [
        { modality: 'img', agent: 's1' },
        { modality: 'lab', agent: 's2' },
      ],
      aggregator: 'agg',
      predictor: 'pred',
    },
    { text: 'note', modalities: { img: 'x', lab: 'y' } },
  );
  assert.deepEqual(stages.map((s) => s.kind), ['specialist', 'specialist', 'aggregator', 'predictor']);
  assert.equal(stages[0].modality, 'img');
  assert.equal(stages[1].modality, 'lab');
});

test('planStages rejects missing modality input', () => {
  assert.throws(
    () => planStages(
      { specialists: [{ modality: 'img', agent: 's1' }], aggregator: 'agg', predictor: 'pred' },
      { text: 'note', modalities: {} },
    ),
    /missing modality/,
  );
});

test('resolveContradictions drops contradicted summaries', () => {
  const out = resolveContradictions('confirmed', [
    { summary: 'a', contradictsConfirmed: false },
    { summary: 'b', contradictsConfirmed: true, modality: 'img' },
  ]);
  assert.deepEqual(out.kept, ['a']);
  assert.equal(out.dropped.length, 1);
  assert.equal(out.dropped[0].modality, 'img');
});

test('resolveContradictions rejects empty summary', () => {
  assert.throws(() => resolveContradictions('x', [{ summary: '' }]), TypeError);
});

test('apply provides the service and registers the trigger tool', () => {
  const { ctx, provided, tools } = makeCtx();
  const svc = apply(ctx, {});
  assert.equal(provided.get('momaPipeline'), svc);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'moma_pipeline');
  assert.deepEqual(tools[0].parameters.required, [
    'text',
    'modalities',
    'specialists',
    'aggregator',
    'predictor',
  ]);
});

test('apply runs full pipeline in order with legacy stage functions', async () => {
  const calls = [];
  const { ctx } = makeCtx();
  const svc = apply(ctx, {});
  svc.registerSpecialist('img', async (v) => { calls.push('img'); return `img:${v}`; });
  svc.registerSpecialist('lab', async (v) => { calls.push('lab'); return `lab:${v}`; });
  const result = await svc.run(
    { text: 'note', modalities: { img: 'I', lab: 'L' } },
    {
      spec: {
        specialists: [
          { modality: 'img', agent: 's1' },
          { modality: 'lab', agent: 's2' },
        ],
        aggregator: 'agg',
        predictor: 'pred',
      },
      aggregator: async (merged) => { calls.push('agg'); return `agg(${merged})`; },
      predictor: async (agg) => { calls.push('pred'); return `pred(${agg})`; },
    },
  );
  assert.deepEqual(calls, ['img', 'lab', 'agg', 'pred']);
  assert.match(result.prediction, /^pred\(agg\(note/);
  assert.equal(result.trace.length, 4);
});

test('apply resolves named aggregator and predictor agents', async () => {
  const calls = [];
  const { ctx } = makeCtx();
  const svc = apply(ctx, {});
  svc.registerSpecialist('img', async (v) => { calls.push('img'); return `IMG(${v})`; });
  svc.registerSpecialist('lab', async (v) => { calls.push('lab'); return `LAB(${v})`; });
  svc.setAgentResolver(simpleResolver(calls));

  const result = await svc.run(
    { text: 'N0', modalities: { img: 'I0', lab: 'L0' } },
    {
      spec: {
        specialists: [
          { modality: 'img', agent: 'cxr-agent' },
          { modality: 'lab', agent: 'tabular-agent' },
        ],
        aggregator: 'agg',
        predictor: 'pred',
      },
    },
  );
  assert.deepEqual(calls, ['img', 'lab', 'agg', 'pred']);
  assert.equal(result.prediction, 'PRED<AGG<N0\n\nIMG(I0)\n\nLAB(L0)>>');
  assert.equal(result.aggregated, 'AGG<N0\n\nIMG(I0)\n\nLAB(L0)>');
  assert.deepEqual(result.trace.map((s) => s.stage), ['specialist', 'specialist', 'aggregator', 'predictor']);
  assert.equal(svc.getEvents().length, 1);
});

test('apply rejects missing specialist', async () => {
  const { ctx } = makeCtx();
  const svc = apply(ctx, {});
  await assert.rejects(
    svc.run(
      { text: 'note', modalities: { img: 'I' } },
      {
        spec: { specialists: [{ modality: 'img', agent: 's1' }], aggregator: 'agg', predictor: 'pred' },
        aggregator: async () => 'a',
        predictor: async () => 'p',
      },
    ),
    /no specialist registered/,
  );
});

test('apply rejects unresolvable agents and does not record failed runs', async () => {
  const { ctx } = makeCtx();
  const svc = apply(ctx, {});
  svc.registerSpecialist('img', async (v) => `IMG(${v})`);
  svc.setAgentResolver(simpleResolver([]));
  await assert.rejects(
    svc.run(
      { text: 'N7', modalities: { img: 'I7' } },
      {
        spec: {
          specialists: [{ modality: 'img', agent: 'cxr-agent' }],
          aggregator: 'missing-agent',
          predictor: 'pred',
        },
      },
    ),
    /aggregator|resolve|agent/i,
  );
  assert.equal(svc.getEvents().length, 0);
});

test('apply rejects empty stage output and empty input text', async () => {
  const { ctx } = makeCtx();
  const svc = apply(ctx, {});
  svc.registerSpecialist('blank', async () => '   ');
  svc.setAgentResolver(simpleResolver([]));
  await assert.rejects(
    svc.run(
      { text: 'N6', modalities: { blank: 'B6' } },
      { spec: { specialists: [{ modality: 'blank', agent: 'b' }], aggregator: 'agg', predictor: 'pred' } },
    ),
    /empty/i,
  );
  await assert.rejects(
    svc.run(
      { text: '', modalities: { blank: 'B6' } },
      { spec: { specialists: [{ modality: 'blank', agent: 'b' }], aggregator: 'agg', predictor: 'pred' } },
    ),
    /text/i,
  );
  assert.equal(svc.getEvents().length, 0);
});

test('registerSpecialist disposer is idempotent and leaves a later registration', async () => {
  const { ctx } = makeCtx();
  const svc = apply(ctx, {});
  const offFirst = svc.registerSpecialist('img', async () => 'first');
  const offSecond = svc.registerSpecialist('img', async () => 'second');
  assert.deepEqual(svc.listSpecialists(), ['img']);
  offFirst();
  offFirst();
  assert.deepEqual(svc.listSpecialists(), ['img']);
  offSecond();
  assert.deepEqual(svc.listSpecialists(), []);
});

test('trigger tool executes the same service and renders the pipeline result', async () => {
  const calls = [];
  const { ctx, tools } = makeCtx();
  const svc = apply(ctx, {});
  svc.registerSpecialist('img', async (v) => { calls.push('img'); return `IMG(${v})`; });
  svc.registerSpecialist('lab', async (v) => { calls.push('lab'); return `LAB(${v})`; });
  svc.setAgentResolver(simpleResolver(calls));

  const definition = tools[0];
  const value = await definition.execute({
    text: 'N0',
    modalities: { img: 'I0', lab: 'L0' },
    specialists: [
      { modality: 'img', agent: 'cxr-agent' },
      { modality: 'lab', agent: 'tabular-agent' },
    ],
    aggregator: 'agg',
    predictor: 'pred',
  });
  assert.deepEqual(calls, ['img', 'lab', 'agg', 'pred']);
  assert.equal(value.prediction, 'PRED<AGG<N0\n\nIMG(I0)\n\nLAB(L0)>>');
  const rendered = definition.output.render({}, value);
  assert.equal(rendered[0].type, 'text');
  assert.ok(rendered[0].text.includes('IMG(I0)'));
  assert.ok(rendered[0].text.includes('LAB(L0)'));
  assert.ok(rendered[0].text.includes('AGG<'));
  assert.ok(rendered[0].text.includes('PRED<'));
  assert.equal(svc.getEvents().length, 1);
});

/**
 * Behavior check against the real DSH host (no fake ctx): the plugin is
 * already loaded, so this exercises the provided service and the registered
 * model-visible tool with the host's own registries.
 */
export async function runtimeCheck(ctx, assert, _meta = {}) {
  assert.ok(ctx, 'ctx required');
  const svc = ctx.momaPipeline;
  assert.ok(svc, 'momaPipeline service must be provided');
  assert.equal(typeof svc.run, 'function');
  assert.equal(typeof svc.registerSpecialist, 'function');
  assert.equal(typeof svc.setAgentResolver, 'function', 'pluggable agent resolver is declared');
  assert.equal(typeof svc.getEvents, 'function', 'pipeline stage events must be observable');
  assert.equal(typeof ctx.agents?.create, 'function', 'native agent factory must remain available');
  assert.equal(typeof ctx.agents?.resume, 'function', 'native agent factory must remain available');

  const eventsBefore = svc.getEvents().length;
  const calls = [];
  const offImg = svc.registerSpecialist('img', async (v) => {
    calls.push(`img:${v}`);
    return `IMG(${v})`;
  });
  const offLab = svc.registerSpecialist('lab', async (v) => {
    calls.push(`lab:${v}`);
    return `LAB(${v})`;
  });
  assert.equal(typeof offImg, 'function', 'registerSpecialist must return a disposer');
  assert.equal(typeof offLab, 'function');
  svc.setAgentResolver(simpleResolver(calls));

  const result = await svc.run(
    { text: 'N0', modalities: { img: 'I0', lab: 'L0' } },
    {
      spec: {
        specialists: [
          { modality: 'img', agent: 'cxr-agent' },
          { modality: 'lab', agent: 'tabular-agent' },
        ],
        aggregator: 'agg',
        predictor: 'pred',
      },
    },
  );
  assert.deepEqual(calls, ['img:I0', 'lab:L0', 'agg', 'pred']);
  assert.deepEqual(result.trace.map((s) => s.stage), ['specialist', 'specialist', 'aggregator', 'predictor']);
  assert.equal(result.prediction, 'PRED<AGG<N0\n\nIMG(I0)\n\nLAB(L0)>>');
  assert.equal(svc.getEvents().length, eventsBefore + 1);

  await assert.rejects(
    svc.run(
      { text: 'N3', modalities: { img: 'I3' } },
      {
        spec: {
          specialists: [
            { modality: 'img', agent: 'a' },
            { modality: 'img', agent: 'b' },
          ],
          aggregator: 'agg',
          predictor: 'pred',
        },
      },
    ),
    /duplicate/i,
  );
  await assert.rejects(
    svc.run(
      { text: 'N4', modalities: { img: 'I4' } },
      {
        spec: {
          specialists: [
            { modality: 'img', agent: 'a' },
            { modality: 'lab', agent: 'b' },
          ],
          aggregator: 'agg',
          predictor: 'pred',
        },
      },
    ),
    /missing modality/i,
  );
  await assert.rejects(
    svc.run(
      { text: 'N5', modalities: { mri: 'M5' } },
      { spec: { specialists: [{ modality: 'mri', agent: 'm' }], aggregator: 'agg', predictor: 'pred' } },
    ),
    /specialist|register/i,
  );
  svc.registerSpecialist('blank', async () => '   ');
  await assert.rejects(
    svc.run(
      { text: 'N6', modalities: { blank: 'B6' } },
      { spec: { specialists: [{ modality: 'blank', agent: 'b' }], aggregator: 'agg', predictor: 'pred' } },
    ),
    /empty/i,
  );
  await assert.rejects(
    svc.run(
      { text: 'N7', modalities: { img: 'I7' } },
      {
        spec: {
          specialists: [{ modality: 'img', agent: 'cxr-agent' }],
          aggregator: 'missing-agent',
          predictor: 'pred',
        },
      },
    ),
    /aggregator|resolve|agent/i,
  );
  await assert.rejects(
    svc.run(
      { text: '', modalities: { img: 'I8' } },
      { spec: { specialists: [{ modality: 'img', agent: 'cxr-agent' }], aggregator: 'agg', predictor: 'pred' } },
    ),
    /text/i,
  );
  assert.equal(svc.getEvents().length, eventsBefore + 1, 'failed runs are not completed events');

  const tool = typeof ctx.tools?.get === 'function' ? ctx.tools.get('moma_pipeline') : undefined;
  assert.ok(tool, 'moma_pipeline must be registered through the real tool registry');
  const toolResult = await tool.execute({
    text: 'N10',
    modalities: { img: 'I10' },
    specialists: [{ modality: 'img', agent: 'cxr-agent' }],
    aggregator: 'agg',
    predictor: 'pred',
  });
  assert.equal(toolResult.prediction, 'PRED<AGG<N10\n\nIMG(I10)>>');
  assert.ok(toolResult.aggregated.includes('IMG(I10)'));
  assert.equal(svc.getEvents().length, eventsBefore + 2);

  offLab();
  await assert.rejects(
    svc.run(
      { text: 'N9', modalities: { lab: 'L9' } },
      { spec: { specialists: [{ modality: 'lab', agent: 'tabular-agent' }], aggregator: 'agg', predictor: 'pred' } },
    ),
    /specialist|register/i,
  );
  offImg();
}