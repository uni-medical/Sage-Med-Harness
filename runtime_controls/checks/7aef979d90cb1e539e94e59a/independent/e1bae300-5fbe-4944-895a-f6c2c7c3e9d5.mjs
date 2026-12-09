// LOCKED: false
/**
 * Independent acceptance for the MoMA sequential-orchestration extension.
 *
 * Access decision (recorded in review.json):
 *  - This Entry is an orchestration *extension service*, not an AgentFactory.
 *    It must keep the native agent loop and native `ctx.agents.create/resume`.
 *  - The service is provided as `ctx.momaPipeline` and is the place where the
 *    four MoMA stages live: specialists -> deterministic concatenation ->
 *    aggregator -> predictor.
 *  - Because a service alone cannot take part in a real Agent turn, the plugin
 *    must also expose one thin model-visible trigger tool, `moma_pipeline`,
 *    which executes the same service. The service remains the control logic;
 *    the tool is only the turn-facing entry point.
 *
 * Required real contract (the fixer must implement this; see review.json):
 *   ctx.momaPipeline.registerSpecialist(modality, fn) -> disposer
 *   ctx.momaPipeline.setAgentResolver(fn)
 *       fn(agentName, stage) -> async (payload, info) => string  (or undefined)
 *   ctx.momaPipeline.run(input, { spec }) -> { trace, prediction, ... }
 *       input: { text: string, modalities: { [modality]: data } }
 *       spec:  { specialists: [{ modality, agent }], aggregator, predictor }
 *   ctx.momaPipeline.getEvents() -> one record per completed run
 *   tool `moma_pipeline` arguments:
 *       { text, modalities, specialists: [{modality, agent}], aggregator, predictor }
 *
 * These checks do not import the plugin source and do not fake the host.
 */

import path from 'node:path';
import { randomUUID } from 'node:crypto';

const STAGES = ['specialist', 'specialist', 'aggregator', 'predictor'];

function requireService(ctx) {
  const svc = ctx?.momaPipeline;
  if (!svc || typeof svc !== 'object') {
    throw new Error('plugin did not provide ctx.momaPipeline');
  }
  return svc;
}

/** Read only real text blocks of a single model request; never recurse metadata. */
function textBlocks(message) {
  const content = message?.content;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text);
}

function requestText(request) {
  const messages = request?.messages;
  if (!Array.isArray(messages)) return '';
  return messages.flatMap(textBlocks).join('\n');
}

function specFrom(modalities, aggregator, predictor) {
  return {
    specialists: modalities.map((modality) => ({ modality, agent: `${modality}-agent` })),
    aggregator,
    predictor,
  };
}

function resolverTrace(calls) {
  return (name) => {
    if (name === 'agg') {
      return async (merged) => {
        calls.push('agg');
        return `AGG<${merged}>`;
      };
    }
    if (name === 'pred') {
      return async (aggregated) => {
        calls.push('pred');
        return `PRED<${aggregated}>`;
      };
    }
    return undefined;
  };
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration');
  const svc = requireService(ctx);

  assert.equal(typeof svc.registerSpecialist, 'function');
  assert.equal(typeof svc.run, 'function');
  assert.equal(typeof svc.setAgentResolver, 'function', 'pluggable agent resolver is declared');
  assert.equal(typeof svc.getEvents, 'function', 'pipeline stage events must be observable');
  assert.equal(typeof ctx.agents?.create, 'function', 'native agent factory must remain available');
  assert.equal(typeof ctx.agents?.resume, 'function', 'native agent factory must remain available');

  const calls = [];
  const offImg = svc.registerSpecialist('img', async (value) => {
    calls.push(`img:${value}`);
    return `IMG(${value})`;
  });
  const offLab = svc.registerSpecialist('lab', async (value) => {
    calls.push(`lab:${value}`);
    return `LAB(${value})`;
  });
  assert.equal(typeof offImg, 'function', 'registerSpecialist must return a disposer');
  assert.equal(typeof offLab, 'function');
  svc.setAgentResolver(resolverTrace(calls));

  // (1) fixed order: specialists in spec order, then aggregator, then predictor.
  const both = specFrom(['img', 'lab'], 'agg', 'pred');
  const first = await svc.run(
    { text: 'N0', modalities: { img: 'I0', lab: 'L0' } },
    { spec: both },
  );
  assert.deepEqual(calls, ['img:I0', 'lab:L0', 'agg', 'pred']);
  assert.deepEqual(first.trace.map((stage) => stage.stage), STAGES);
  assert.deepEqual(
    first.trace.filter((stage) => stage.stage === 'specialist').map((stage) => stage.modality),
    ['img', 'lab'],
  );
  assert.equal(first.prediction, 'PRED<AGG<N0\n\nIMG(I0)\n\nLAB(L0)>>');
  // The predictor must see the aggregator output, not the raw clinical text.
  assert.ok(first.prediction.includes('AGG<N0'), 'predictor input must be the aggregated summary');

  // (2) input variation: declared order, not object key order; both text and
  //     summaries are concatenated in the MoMA formula order.
  calls.length = 0;
  const reversedSpec = {
    specialists: [
      { modality: 'lab', agent: 'tabular-agent' },
      { modality: 'img', agent: 'cxr-agent' },
    ],
    aggregator: 'agg',
    predictor: 'pred',
  };
  const reversed = await svc.run(
    { text: 'N1', modalities: { img: 'I1', lab: 'L1' } },
    { spec: reversedSpec },
  );
  assert.deepEqual(calls, ['lab:L1', 'img:I1', 'agg', 'pred']);
  assert.equal(reversed.prediction, 'PRED<AGG<N1\n\nLAB(L1)\n\nIMG(I1)>>');
  assert.notEqual(first.prediction, reversed.prediction);

  // (3) removing a modality removes its stage and its summary, even when the
  //     caller still passes that modality's payload.
  calls.length = 0;
  const onlyImg = await svc.run(
    { text: 'N2', modalities: { img: 'I2', lab: 'L2' } },
    {
      spec: {
        specialists: [{ modality: 'img', agent: 'cxr-agent' }],
        aggregator: 'agg',
        predictor: 'pred',
      },
    },
  );
  assert.deepEqual(calls, ['img:I2', 'agg', 'pred']);
  assert.equal(onlyImg.prediction, 'PRED<AGG<N2\n\nIMG(I2)>>');
  assert.ok(!onlyImg.prediction.includes('LAB('), 'lab summary leaked without a lab specialist');

  // (4) completed runs are recorded for evaluation, in order.
  const events = svc.getEvents();
  assert.equal(events.length, 3);
  assert.equal(events.at(-1).trace.length, 3);
  assert.deepEqual(events.at(-1).trace.map((stage) => stage.stage), [
    'specialist',
    'aggregator',
    'predictor',
  ]);

  // (5) deterministic validation and negative cases.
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
    'duplicate specialist modality must be rejected',
  );

  await assert.rejects(
    svc.run(
      { text: 'N4', modalities: { img: 'I4' } },
      { spec: specFrom(['img', 'lab'], 'agg', 'pred') },
    ),
    /missing modality/i,
    'missing modality input must be rejected before aggregation',
  );

  await assert.rejects(
    svc.run({ text: 'N5', modalities: { mri: 'M5' } }, { spec: specFrom(['mri'], 'agg', 'pred') }),
    /specialist|register/i,
    'unregistered specialist must be rejected',
  );

  svc.registerSpecialist('blank', async () => '   ');
  await assert.rejects(
    svc.run({ text: 'N6', modalities: { blank: 'B6' } }, { spec: specFrom(['blank'], 'agg', 'pred') }),
    /empty/i,
    'empty specialist summary must not be concatenated',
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
    'unresolvable aggregator agent must be rejected',
  );

  await assert.rejects(
    svc.run({ text: '', modalities: { img: 'I8' } }, { spec: specFrom(['img'], 'agg', 'pred') }),
    /text/i,
    'empty original clinical text must be rejected',
  );

  // (6) unregistering a specialist removes it from subsequent plans.
  offLab();
  await assert.rejects(
    svc.run({ text: 'N9', modalities: { lab: 'L9' } }, { spec: specFrom(['lab'], 'agg', 'pred') }),
    /specialist|register/i,
    'unregistered specialist must not run',
  );
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'orchestration');
  const svc = requireService(ctx);
  assert.equal(typeof svc.run, 'function');

  // (1) The plugin must keep the native AgentFactory. Use the public registry
  //     API, assert the full native Agent surface, then release the handle.
  const sessionId = `moma-check-${randomUUID()}`;
  const cwd = process.cwd();
  assert.ok(path.isAbsolute(cwd), 'check cwd must be a real absolute directory');
  const handle = await ctx.agents.create({ sessionId, meta: { cwd } });
  assert.ok(handle && handle.agent, 'public agents.create must resolve {agent, dispose}');
  assert.equal(typeof handle.dispose, 'function');
  try {
    const nativeAgent = handle.agent;
    assert.equal(nativeAgent.session.id, sessionId);
    assert.ok(
      typeof nativeAgent.session.header.cwd === 'string' &&
        path.isAbsolute(nativeAgent.session.header.cwd),
      'native session must carry a real working directory',
    );
    assert.equal(typeof nativeAgent.session.append, 'function');
    for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
      assert.equal(typeof nativeAgent[method], 'function', `native agent is missing ${method}`);
    }
  } finally {
    await handle.dispose();
  }

  // (2) Prepare the task input through the real service, then drive a real
  //     Agent turn whose deterministic model response calls the trigger tool.
  const calls = [];
  const taskText = '58岁男性，车祸后右侧胸痛，胸片提示右下肺野片状影。';
  const taskImg = '右下肺野片状影，未见气胸';
  const taskLab = 'BUN 44 mg/dL，Cr 1.8 mg/dL';
  const eventsBefore = svc.getEvents().length;

  const before = (agent) => {
    assert.ok(agent && agent.session, 'before must receive a real Agent');
    assert.ok(path.isAbsolute(agent.session.header.cwd));
    svc.registerSpecialist('img', async (value) => {
      calls.push('img');
      return `IMG(${value})`;
    });
    svc.registerSpecialist('lab', async (value) => {
      calls.push('lab');
      return `LAB(${value})`;
    });
    svc.setAgentResolver((name) => {
      if (name === 'aggregator-agent') {
        return async (merged) => {
          calls.push('agg');
          return `AGG<${merged}>`;
        };
      }
      if (name === 'predictor-agent') {
        return async (aggregated) => {
          calls.push('pred');
          return `PRED<${aggregated}>`;
        };
      }
      return undefined;
    });
  };

  const result = await runTask({
    prompt:
      '请用 moma_pipeline 处理这条临床记录与两种模态数据，并按 specialist→aggregator→predictor 的顺序报告结果。',
    responses: [
      {
        tool: 'moma_pipeline',
        arguments: {
          text: taskText,
          modalities: { img: taskImg, lab: taskLab },
          specialists: [
            { modality: 'img', agent: 'cxr-agent' },
            { modality: 'lab', agent: 'tabular-agent' },
          ],
          aggregator: 'aggregator-agent',
          predictor: 'predictor-agent',
        },
      },
      'MoMA 流水线已完成：两个 specialist 依次产出摘要，aggregator 合并后由 predictor 给出结果。',
    ],
    before,
    after: (agent) => {
      assert.ok(agent && agent.session, 'after must receive the real task Agent');
    },
  });

  // (3) The tool result is real feedback in the next model request.
  assert.ok(Array.isArray(result.requests), 'runTask must return real model requests');
  assert.ok(result.requests.length >= 2, 'the tool call must produce a follow-up model request');
  const visible = requestText(result.requests[1]);
  assert.ok(visible.includes(`IMG(${taskImg})`), 'image summary must reach the next request');
  assert.ok(visible.includes(`LAB(${taskLab})`), 'lab summary must reach the next request');
  assert.ok(visible.includes('AGG<'), 'aggregator output must reach the next request');
  assert.ok(visible.includes('PRED<'), 'predictor output must reach the next request');
  assert.ok(visible.includes(taskText), 'original clinical text must remain in the aggregated input');
  assert.ok(
    visible.indexOf('IMG(') < visible.indexOf('LAB('),
    'specialist summaries must keep the declared order in the aggregated input',
  );

  // (4) The same real service produced the turn's pipeline trace.
  assert.deepEqual(calls, ['img', 'lab', 'agg', 'pred']);
  const eventsAfter = svc.getEvents();
  assert.equal(eventsAfter.length, eventsBefore + 1, 'one completed pipeline run per tool call');
  const last = eventsAfter.at(-1);
  assert.deepEqual(last.trace.map((stage) => stage.stage), [
    'specialist',
    'specialist',
    'aggregator',
    'predictor',
  ]);
  assert.deepEqual(
    last.trace.filter((stage) => stage.stage === 'specialist').map((stage) => stage.modality),
    ['img', 'lab'],
  );

  // (5) Real session events show the tool call/result of the task.
  assert.ok(Array.isArray(result.events), 'runTask must return real session events');
  assert.ok(
    result.events.some((event) => JSON.stringify(event).includes('moma_pipeline')),
    'the real session must record the moma_pipeline tool call',
  );
}