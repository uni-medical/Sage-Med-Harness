export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const compiler = ctx.reflect.get('bcerWorkflowCompiler');
  assert.ok(compiler);
  assert.equal(typeof compiler.compile, 'function');

  const rid = globalThis.crypto.randomUUID();
  const ingestId = 'ingest-' + rid;
  const transformId = 'transform-' + rid;
  const publishId = 'publish-' + rid;

  // 正常路径：只补派发必需的默认值和唯一可判定的依赖链接，保留显式实参，不补非必需默认项。
  const positivePlan = {
    steps: [
      { id: ingestId, tool: 'collect', args: { existingValue: 'kept-' + rid } },
      { id: transformId, tool: 'transform' },
      { id: publishId, tool: 'publish' }
    ]
  };
  const positiveConstraints = {
    allowedTools: ['collect', 'transform', 'publish'],
    requiredOutputs: ['report'],
    interfaces: {
      collect: {
        requiredArgs: ['kind'],
        defaults: { kind: 'raw-' + rid, optionalOnly: 'should-not-fill-' + rid },
        outputFields: ['items']
      },
      transform: {
        requiredArgs: ['source', 'mode'],
        defaults: { mode: 'safe-' + rid },
        outputFields: ['items']
      },
      publish: {
        requiredArgs: ['items'],
        outputFields: ['report']
      }
    },
    dependencies: [
      { toStep: transformId, arg: 'source', fromStep: ingestId, field: 'items' },
      { toStep: publishId, arg: 'items', fromStep: transformId, field: 'items' }
    ]
  };

  const positiveBefore = JSON.stringify(positivePlan);
  const graph = compiler.compile({ plan: positivePlan, constraints: positiveConstraints });

  assert.equal(graph.runnable, true);
  assert.equal(graph.issues.length, 0);
  assert.deepEqual(graph.filledDefaults, [
    { stepId: ingestId, arg: 'kind', value: 'raw-' + rid },
    { stepId: transformId, arg: 'mode', value: 'safe-' + rid }
  ]);
  assert.deepEqual(graph.filledLinks, [
    { from: ingestId, to: transformId, arg: 'source', field: 'items' },
    { from: transformId, to: publishId, arg: 'items', field: 'items' }
  ]);
  assert.deepEqual(graph.nodes[0].args, {
    existingValue: 'kept-' + rid,
    kind: 'raw-' + rid
  });
  assert.equal(Object.keys(graph.nodes[0].args).includes('optionalOnly'), false);
  assert.deepEqual(graph.nodes[1].args, { mode: 'safe-' + rid });
  assert.deepEqual(graph.nodes[1].deps, [
    { from: ingestId, arg: 'source', field: 'items' }
  ]);
  assert.equal(Object.keys(graph.nodes[2]).includes('args'), false);
  assert.deepEqual(graph.nodes[2].deps, [
    { from: transformId, arg: 'items', field: 'items' }
  ]);
  assert.deepEqual(graph.edges, [
    { from: ingestId, to: transformId, arg: 'source', field: 'items' },
    { from: transformId, to: publishId, arg: 'items', field: 'items' }
  ]);
  assert.deepEqual(graph.bounds, {
    allowedTools: ['collect', 'transform', 'publish'],
    requiredOutputs: ['report']
  });
  assert.equal(JSON.stringify(positivePlan), positiveBefore);

  // 反例/对照：显式给出所有必需参数时，不覆盖显式值，也不额外补默认或链接。
  const explicitIngest = 'ex-ingest-' + rid;
  const explicitTransform = 'ex-transform-' + rid;
  const explicitPublish = 'ex-publish-' + rid;
  const explicitPlan = {
    steps: [
      { id: explicitIngest, tool: 'collect', args: { kind: 'manual-' + rid } },
      {
        id: explicitTransform,
        tool: 'transform',
        args: { source: 'preset-' + rid, mode: 'manual-' + rid }
      },
      { id: explicitPublish, tool: 'publish', args: { items: 'preset-' + rid } }
    ]
  };
  const explicitConstraints = {
    allowedTools: ['collect', 'transform', 'publish'],
    interfaces: positiveConstraints.interfaces,
    dependencies: [
      { toStep: explicitTransform, arg: 'source', fromStep: explicitIngest, field: 'items' },
      { toStep: explicitPublish, arg: 'items', fromStep: explicitTransform, field: 'items' }
    ]
  };
  const explicitBefore = JSON.stringify(explicitPlan);
  const explicitGraph = compiler.compile({ plan: explicitPlan, constraints: explicitConstraints });

  assert.equal(explicitGraph.runnable, true);
  assert.equal(explicitGraph.issues.length, 0);
  assert.equal(explicitGraph.filledDefaults.length, 0);
  assert.equal(explicitGraph.filledLinks.length, 0);
  assert.equal(explicitGraph.edges.length, 0);
  assert.deepEqual(explicitGraph.nodes[0].args, { kind: 'manual-' + rid });
  assert.deepEqual(explicitGraph.nodes[1].args, {
    source: 'preset-' + rid,
    mode: 'manual-' + rid
  });
  assert.equal(Object.keys(explicitGraph.nodes[1]).includes('deps'), false);
  assert.deepEqual(explicitGraph.nodes[2].args, { items: 'preset-' + rid });
  assert.equal(Object.keys(explicitGraph.nodes[2]).includes('deps'), false);
  assert.equal(JSON.stringify(explicitPlan), explicitBefore);

  // 拒绝路径：缺失必需参数且无默认值，不得猜测补齐。
  const missingId = 'missing-' + rid;
  const missingGraph = compiler.compile({
    plan: { steps: [{ id: missingId, tool: 'strictTool', args: {} }] },
    constraints: {
      interfaces: {
        strictTool: { requiredArgs: ['needed'], outputFields: ['out'] }
      }
    }
  });
  assert.equal(missingGraph.runnable, false);
  assert.equal(missingGraph.filledDefaults.length, 0);
  assert.deepEqual(missingGraph.nodes[0].args, {});
  assert.equal(missingGraph.issues.some(i => i.reason === 'missingRequiredArg'), true);

  // 拒绝路径：相同来源有多个候选，链接有歧义，不得任选其一。
  const ambA = 'amb-a-' + rid;
  const ambB = 'amb-b-' + rid;
  const ambC = 'amb-c-' + rid;
  const ambiguousGraph = compiler.compile({
    plan: {
      steps: [
        { id: ambA, tool: 'collect' },
        { id: ambB, tool: 'collect' },
        { id: ambC, tool: 'transform', args: { mode: 'manual-' + rid } }
      ]
    },
    constraints: {
      allowedTools: ['collect', 'transform'],
      interfaces: {
        collect: { requiredArgs: [], outputFields: ['items'] },
        transform: {
          requiredArgs: ['source', 'mode'],
          defaults: { mode: 'auto-' + rid },
          outputFields: ['done']
        }
      },
      dependencies: [
        { toStep: ambC, arg: 'source', fromTool: 'collect', field: 'items' }
      ]
    }
  });
  assert.equal(ambiguousGraph.runnable, false);
  assert.equal(ambiguousGraph.issues.some(i => i.reason === 'ambiguousLink'), true);
  assert.equal(ambiguousGraph.filledDefaults.length, 0);
  assert.equal(ambiguousGraph.filledLinks.length, 0);
  assert.equal(Object.keys(ambiguousGraph.nodes[2]).includes('deps'), false);
  assert.deepEqual(ambiguousGraph.nodes[2].args, { mode: 'manual-' + rid });

  // 拒绝路径：规则要求的来源不存在，不得猜测补齐。
  const noSourceId = 'no-source-' + rid;
  const noSourceGraph = compiler.compile({
    plan: { steps: [{ id: noSourceId, tool: 'transform', args: { mode: 'manual-' + rid } }] },
    constraints: {
      interfaces: {
        transform: {
          requiredArgs: ['source', 'mode'],
          defaults: { mode: 'auto-' + rid },
          outputFields: ['done']
        }
      },
      dependencies: [
        { toStep: noSourceId, arg: 'source', fromTool: 'never-' + rid, field: 'items' }
      ]
    }
  });
  assert.equal(noSourceGraph.runnable, false);
  assert.equal(noSourceGraph.issues.some(i => i.reason === 'missingSource'), true);
  assert.equal(noSourceGraph.filledDefaults.length, 0);
  assert.equal(noSourceGraph.filledLinks.length, 0);

  // 拒绝路径：工具不在允许集合中，不得派发也不得补默认值。
  const forbiddenId = 'forb-' + rid;
  const forbiddenGraph = compiler.compile({
    plan: { steps: [{ id: forbiddenId, tool: 'forbidden', args: {} }] },
    constraints: {
      allowedTools: ['allowedTool'],
      interfaces: {
        forbidden: {
          requiredArgs: ['x'],
          defaults: { x: 'should-not-fill-' + rid },
          outputFields: ['out']
        }
      }
    }
  });
  assert.equal(forbiddenGraph.runnable, false);
  assert.equal(forbiddenGraph.issues.some(i => i.reason === 'toolNotAllowed'), true);
  assert.equal(forbiddenGraph.filledDefaults.length, 0);
  assert.deepEqual(forbiddenGraph.nodes[0].args, {});

  // 拒绝路径：显式依赖的字段无效，不得视为可运行图。
  const producerId = 'producer-' + rid;
  const consumerId = 'consumer-' + rid;
  const badFieldGraph = compiler.compile({
    plan: {
      steps: [
        { id: producerId, tool: 'producer', args: {} },
        {
          id: consumerId,
          tool: 'consumer',
          args: { mode: 'manual-' + rid },
          deps: [{ from: producerId, arg: 'source', field: 'badField' }]
        }
      ]
    },
    constraints: {
      allowedTools: ['producer', 'consumer'],
      interfaces: {
        producer: { requiredArgs: [], outputFields: ['goodField'] },
        consumer: {
          requiredArgs: ['source', 'mode'],
          defaults: { mode: 'should-not-fill-' + rid },
          outputFields: ['done']
        }
      }
    }
  });
  assert.equal(badFieldGraph.runnable, false);
  assert.equal(badFieldGraph.issues.some(i => i.reason === 'unknownOutputField'), true);
  assert.equal(badFieldGraph.filledDefaults.length, 0);
  assert.equal(badFieldGraph.filledLinks.length, 0);

  // 拒绝路径：重复步骤 ID，不得猜测采用其中一个。
  const duplicateId = 'dup-' + rid;
  const duplicateGraph = compiler.compile({
    plan: {
      steps: [
        { id: duplicateId, tool: 'collect', args: { kind: 'manual-' + rid } },
        { id: duplicateId, tool: 'collect', args: { kind: 'manual2-' + rid } }
      ]
    },
    constraints: {
      interfaces: {
        collect: {
          requiredArgs: ['kind'],
          defaults: { kind: 'default-' + rid },
          outputFields: ['items']
        }
      }
    }
  });
  assert.equal(duplicateGraph.runnable, false);
  assert.equal(duplicateGraph.issues.some(i => i.reason === 'repeatedStepId'), true);
  assert.equal(duplicateGraph.filledDefaults.length, 0);

  // 拒绝路径：依赖成环，不得派发。
  const cycleA = 'cycle-a-' + rid;
  const cycleB = 'cycle-b-' + rid;
  const cycleGraph = compiler.compile({
    plan: {
      steps: [
        {
          id: cycleA,
          tool: 'stepA',
          args: { v: 1 },
          deps: [{ from: cycleB, arg: 'in', field: 'out' }]
        },
        {
          id: cycleB,
          tool: 'stepB',
          args: { v: 2 },
          deps: [{ from: cycleA, arg: 'in', field: 'out' }]
        }
      ]
    },
    constraints: {
      allowedTools: ['stepA', 'stepB'],
      interfaces: {
        stepA: { requiredArgs: ['in'], outputFields: ['out'] },
        stepB: { requiredArgs: ['in'], outputFields: ['out'] }
      }
    }
  });
  assert.equal(cycleGraph.runnable, false);
  assert.equal(cycleGraph.issues.some(i => i.reason === 'dependencyCycle'), true);
  assert.equal(cycleGraph.filledDefaults.length, 0);
  assert.equal(cycleGraph.filledLinks.length, 0);

  // 拒绝路径：输入本身非法。
  const invalidPlanGraph = compiler.compile(null);
  assert.equal(invalidPlanGraph.runnable, false);
  assert.equal(invalidPlanGraph.issues.some(i => i.reason === 'invalidPlan'), true);
  const invalidConstraintsGraph = compiler.compile({ plan: { steps: [] }, constraints: null });
  assert.equal(invalidConstraintsGraph.runnable, false);
  assert.equal(invalidConstraintsGraph.issues.some(i => i.reason === 'invalidConstraints'), true);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const compiler = ctx.reflect.get('bcerWorkflowCompiler');
  assert.ok(compiler);
  assert.equal(typeof compiler.compile, 'function');

  const rid = globalThis.crypto.randomUUID();
  const makeId = 'int-ingest-' + rid;
  const useId = 'int-publish-' + rid;

  const plan = {
    steps: [
      { id: makeId, tool: 'collect', args: {} },
      { id: useId, tool: 'publish' }
    ]
  };
  const constraints = {
    allowedTools: ['collect', 'publish'],
    requiredOutputs: ['report'],
    interfaces: {
      collect: {
        requiredArgs: ['kind'],
        defaults: { kind: 'int-default-' + rid },
        outputFields: ['items']
      },
      publish: {
        requiredArgs: ['items'],
        outputFields: ['report']
      }
    },
    dependencies: [
      { toStep: useId, arg: 'items', fromStep: makeId, field: 'items' }
    ]
  };

  const before = JSON.stringify(plan);
  let positiveGraph = null;
  let ambiguousGraph = null;

  const result = await runTask({
    prompt: '请确认当前工作流编译服务可用，不执行额外工具。',
    responses: ['已完成工作流编译检查。'],
    before(agent) {
      positiveGraph = compiler.compile({ plan, constraints });

      const a = 'int-amb-a-' + rid;
      const b = 'int-amb-b-' + rid;
      const c = 'int-amb-c-' + rid;
      ambiguousGraph = compiler.compile({
        plan: {
          steps: [
            { id: a, tool: 'collect', args: { kind: 'manual-' + rid } },
            { id: b, tool: 'collect', args: { kind: 'manual2-' + rid } },
            { id: c, tool: 'transform', args: { mode: 'manual-' + rid } }
          ]
        },
        constraints: {
          allowedTools: ['collect', 'transform'],
          interfaces: {
            collect: { requiredArgs: ['kind'], outputFields: ['items'] },
            transform: {
              requiredArgs: ['source', 'mode'],
              defaults: { mode: 'auto-' + rid },
              outputFields: ['done']
            }
          },
          dependencies: [
            { toStep: c, arg: 'source', fromTool: 'collect', field: 'items' }
          ]
        }
      });
    }
  });

  assert.ok(Array.isArray(result.requests));
  assert.ok(result.requests.length >= 1);
  assert.ok(positiveGraph);
  assert.equal(positiveGraph.runnable, true);
  assert.equal(positiveGraph.issues.length, 0);
  assert.deepEqual(positiveGraph.filledDefaults, [
    { stepId: makeId, arg: 'kind', value: 'int-default-' + rid }
  ]);
  assert.deepEqual(positiveGraph.filledLinks, [
    { from: makeId, to: useId, arg: 'items', field: 'items' }
  ]);
  assert.deepEqual(positiveGraph.nodes[0].args, { kind: 'int-default-' + rid });
  assert.deepEqual(positiveGraph.nodes[1].deps, [
    { from: makeId, arg: 'items', field: 'items' }
  ]);
  assert.deepEqual(positiveGraph.edges, [
    { from: makeId, to: useId, arg: 'items', field: 'items' }
  ]);
  assert.deepEqual(positiveGraph.bounds, {
    allowedTools: ['collect', 'publish'],
    requiredOutputs: ['report']
  });
  assert.equal(JSON.stringify(plan), before);

  assert.ok(ambiguousGraph);
  assert.equal(ambiguousGraph.runnable, false);
  assert.equal(ambiguousGraph.issues.some(i => i.reason === 'ambiguousLink'), true);
  assert.equal(ambiguousGraph.filledDefaults.length, 0);
  assert.equal(ambiguousGraph.filledLinks.length, 0);
}
