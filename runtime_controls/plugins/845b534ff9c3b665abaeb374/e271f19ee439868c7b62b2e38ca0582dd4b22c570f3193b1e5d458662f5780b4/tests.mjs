// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeStage,
  normalizeConfig,
  extractHandoff,
  validateHandoff,
  evaluateLoopBudget,
  calibrationVerdict,
  projectProductionScale,
  buildStagePlan,
  buildStagePrompt,
  runBoundedStage,
  runStageOnAgent,
  runPipeline,
  runDesignScaleDecision,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'lpt-bounded-stage-orchestrator');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('apply only reads services declared in inject', () => {
  const provided = {};
  const ctx = new Proxy({}, {
    get(target, prop) {
      if (prop === 'provide') return (key, value) => { provided[key] = value; };
      if (prop === 'reflect') return { get: () => null };
      // cordis refuses to resolve an undeclared service; the plugin must not need it.
      if (prop === 'systemPrompt') throw new Error('cannot get property "systemPrompt" without inject');
      return undefined;
    },
  });
  const svc = apply(ctx, {});
  assert.ok(provided.lptOrchestrator);
  assert.equal(typeof svc.runPipeline, 'function');
});

test('normalizeStage applies defaults', () => {
  const s = normalizeStage({ id: 'a', skill: 'a-skill' }, 0);
  assert.equal(s.maxToolTurns, 30);
  assert.equal(s.tokenBudget, 150000);
  assert.equal(s.costBudget, null);
  assert.deepEqual(s.requiredHandoffFields, []);
});

test('normalizeStage rejects bad input', () => {
  assert.throws(() => normalizeStage(null, 0), TypeError);
  assert.throws(() => normalizeStage({ id: '', skill: 'x' }, 0), TypeError);
  assert.throws(() => normalizeStage({ id: 'a', skill: 'x', maxToolTurns: 0 }, 0), TypeError);
  assert.throws(() => normalizeStage({ id: 'a', skill: 'x', requiredHandoffFields: [1] }, 0), TypeError);
});

test('normalizeConfig rejects duplicate stage ids', () => {
  assert.throws(() => normalizeConfig({ stages: [{ id: 'a', skill: 'a' }, { id: 'a', skill: 'b' }] }), TypeError);
});

test('normalizeConfig defaults to four stages', () => {
  const cfg = normalizeConfig({});
  assert.deepEqual(cfg.stages.map((s) => s.id), ['target-selection', 'literature-analysis', 'structure-analysis', 'design']);
  assert.equal(cfg.design.pilotScale, 100);
  assert.equal(cfg.design.calibrationScale, 570);
  assert.equal(cfg.design.productionAim, 50);
});

test('extractHandoff reads fenced json block', () => {
  const report = 'text\n```json\n{"target":"X","pdb":"1ABC"}\n```\n';
  assert.deepEqual(extractHandoff(report), { target: 'X', pdb: '1ABC' });
});

test('extractHandoff reads last fenced block', () => {
  const report = '```json\n{"a":1}\n```\nmid\n```json\n{"b":2}\n```';
  assert.deepEqual(extractHandoff(report), { b: 2 });
});

test('extractHandoff falls back to balanced object', () => {
  const report = 'prefix {"k": {"n": 1}} suffix';
  assert.deepEqual(extractHandoff(report), { k: { n: 1 } });
});

test('extractHandoff rejects missing or invalid json', () => {
  assert.throws(() => extractHandoff('no json here'), /no JSON handoff/);
  assert.throws(() => extractHandoff('```json\n{bad}\n```'), /invalid JSON handoff/);
  assert.throws(() => extractHandoff('```json\n[1,2]\n```'), /invalid JSON handoff/);
});

test('validateHandoff reports missing fields', () => {
  assert.deepEqual(validateHandoff({ a: 1 }, ['a', 'b']), { ok: false, missing: ['b'] });
  assert.deepEqual(validateHandoff({ a: 1, b: 2 }, ['a', 'b']), { ok: true, missing: [] });
  assert.deepEqual(validateHandoff(null, ['a']), { ok: false, missing: ['<root>'] });
});

test('evaluateLoopBudget stops on turn limit', () => {
  assert.deepEqual(
    evaluateLoopBudget({ toolTurns: 30, tokensUsed: 0, costUsed: 0, maxToolTurns: 30, tokenBudget: 1000, costBudget: null }),
    { stop: true, reason: 'turn-limit' },
  );
});

test('evaluateLoopBudget stops on token and cost limits', () => {
  assert.equal(
    evaluateLoopBudget({ toolTurns: 1, tokensUsed: 1000, costUsed: 0, maxToolTurns: 30, tokenBudget: 1000, costBudget: null }).reason,
    'token-limit',
  );
  assert.equal(
    evaluateLoopBudget({ toolTurns: 1, tokensUsed: 0, costUsed: 0.5, maxToolTurns: 30, tokenBudget: 1000, costBudget: 0.5 }).reason,
    'cost-limit',
  );
});

test('evaluateLoopBudget continues under limits', () => {
  assert.deepEqual(
    evaluateLoopBudget({ toolTurns: 5, tokensUsed: 10, costUsed: 0.1, maxToolTurns: 30, tokenBudget: 1000, costBudget: 1 }),
    { stop: false, reason: null },
  );
});

test('calibrationVerdict STOP when no hits', () => {
  const v = calibrationVerdict({ hits: 0, evaluated: 570, pessimisticGpuHours: 10, budgetGpuHours: 120, productionAim: 50 });
  assert.equal(v.verdict, 'STOP');
});

test('calibrationVerdict ITERATE when below min hits', () => {
  const v = calibrationVerdict({ hits: 4, evaluated: 570, pessimisticGpuHours: 10, budgetGpuHours: 120, productionAim: 50 });
  assert.equal(v.verdict, 'ITERATE');
});

test('calibrationVerdict SCALE_UP when cost fits', () => {
  const v = calibrationVerdict({ hits: 10, evaluated: 570, pessimisticGpuHours: 100, budgetGpuHours: 120, productionAim: 50 });
  assert.equal(v.verdict, 'SCALE_UP');
  assert.equal(v.productionScale, 50);
});

test('calibrationVerdict SCALE_UP_PARTIAL when cost slightly over', () => {
  const v = calibrationVerdict({ hits: 10, evaluated: 570, pessimisticGpuHours: 150, budgetGpuHours: 120, productionAim: 50 });
  assert.equal(v.verdict, 'SCALE_UP_PARTIAL');
  assert.equal(v.productionScale, 40);
});

test('calibrationVerdict SCALE_UP_PARTIAL at 170 GPU-hours', () => {
  const v = calibrationVerdict({ hits: 10, evaluated: 570, pessimisticGpuHours: 170, budgetGpuHours: 120, productionAim: 50 });
  assert.equal(v.verdict, 'SCALE_UP_PARTIAL');
  assert.equal(v.productionScale, 35);
});

test('calibrationVerdict SCALE_UP_PARTIAL at the inclusive 1.5x boundary', () => {
  const v = calibrationVerdict({ hits: 10, evaluated: 570, pessimisticGpuHours: 180, budgetGpuHours: 120, productionAim: 50 });
  assert.equal(v.verdict, 'SCALE_UP_PARTIAL');
  assert.equal(v.productionScale, 33);
});

test('calibrationVerdict ITERATE when cost far over', () => {
  const v = calibrationVerdict({ hits: 10, evaluated: 570, pessimisticGpuHours: 500, budgetGpuHours: 120, productionAim: 50 });
  assert.equal(v.verdict, 'ITERATE');
});

test('projectProductionScale computes ceil', () => {
  assert.deepEqual(projectProductionScale({ hitRate: 0.1, productionAim: 50 }), { feasible: true, scale: 500 });
  assert.deepEqual(projectProductionScale({ hitRate: 0, productionAim: 50 }), { feasible: false, scale: 0 });
});

test('buildStagePlan wires first stage to user input', () => {
  const plan = buildStagePlan({}, 'design inhibitors');
  assert.equal(plan.length, 4);
  assert.equal(plan[0].userPrompt, 'design inhibitors');
  assert.equal(plan[1].userPrompt, null);
  assert.equal(plan[0].systemPromptId, 'lpt-orchestrator:target-selection');
});

test('buildStagePrompt carries skill, bounded limits and stage input', () => {
  const stage = buildStagePlan({}, '设计 PD-L1 抑制剂')[0];
  const text = buildStagePrompt(stage, '设计 PD-L1 抑制剂');
  assert.ok(text.includes('lpt-orchestrator:target-selection'));
  assert.ok(text.includes('target-selection'));
  assert.ok(text.includes('30 tool turns'));
  assert.ok(text.includes('150000'));
  assert.ok(text.includes('设计 PD-L1 抑制剂'));
});

test('runBoundedStage returns report and budget usage', async () => {
  const stage = buildStagePlan({}, 'x')[0];
  const out = await runBoundedStage(stage, 'x', async () => ({ report: '```json\n{"a":1}\n```', toolTurns: 3, tokensUsed: 100, costUsed: 0.01 }));
  assert.equal(out.interrupted, false);
  assert.equal(out.toolTurns, 3);
});

test('runBoundedStage flags interruption on turn limit', async () => {
  const stage = buildStagePlan({ stages: [{ id: 'a', skill: 'a', maxToolTurns: 2 }] }, 'x')[0];
  const out = await runBoundedStage(stage, 'x', async () => ({ report: 'r', toolTurns: 2, tokensUsed: 0, costUsed: 0 }));
  assert.equal(out.interrupted, true);
  assert.equal(out.interruptReason, 'turn-limit');
});

test('runPipeline completes and chains handoffs', async () => {
  const calls = [];
  const executor = async ({ systemPromptId, userPrompt }) => {
    calls.push({ systemPromptId, userPrompt });
    const n = calls.length;
    return { report: `report ${n}\n\`\`\`json\n{"step":${n}}\n\`\`\``, toolTurns: 1, tokensUsed: 10, costUsed: 0 };
  };
  const res = await runPipeline({ config: { stages: [{ id: 'a', skill: 'a' }, { id: 'b', skill: 'b' }] }, userInput: 'go', executor });
  assert.equal(res.status, 'completed');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].userPrompt, 'go');
  assert.equal(calls[1].userPrompt, '{"step":1}');
  assert.deepEqual(res.finalHandoff, { step: 2 });
});

test('runPipeline resumes completed stages', async () => {
  const calls = [];
  const executor = async ({ userPrompt }) => {
    calls.push(userPrompt);
    return { report: '```json\n{"ok":true}\n```', toolTurns: 1, tokensUsed: 1, costUsed: 0 };
  };
  const completed = new Map([['a', { report: 'cached', handoff: { step: 1 } }]]);
  const res = await runPipeline({ config: { stages: [{ id: 'a', skill: 'a' }, { id: 'b', skill: 'b' }] }, userInput: 'go', executor, completed });
  assert.equal(res.status, 'completed');
  assert.equal(calls.length, 1);
  assert.equal(calls[0], '{"step":1}');
  assert.equal(res.results[0].resumed, true);
});

test('runPipeline stops on invalid handoff', async () => {
  const executor = async () => ({ report: 'no json', toolTurns: 1, tokensUsed: 1, costUsed: 0 });
  const res = await runPipeline({ config: { stages: [{ id: 'a', skill: 'a' }] }, userInput: 'go', executor });
  assert.equal(res.status, 'handoff-invalid');
});

test('runPipeline stops on missing required handoff field', async () => {
  const executor = async () => ({ report: '```json\n{"a":1}\n```', toolTurns: 1, tokensUsed: 1, costUsed: 0 });
  const res = await runPipeline({
    config: { stages: [{ id: 'a', skill: 'a', requiredHandoffFields: ['target'] }] },
    userInput: 'go',
    executor,
  });
  assert.equal(res.status, 'handoff-invalid');
  assert.deepEqual(res.missing, ['target']);
});

test('runPipeline reports interruption', async () => {
  const executor = async () => ({ report: 'r', toolTurns: 30, tokensUsed: 0, costUsed: 0 });
  const res = await runPipeline({ config: { stages: [{ id: 'a', skill: 'a' }] }, userInput: 'go', executor });
  assert.equal(res.status, 'interrupted');
  assert.equal(res.reason, 'turn-limit');
});

test('runPipeline requires an executor or a real agent', async () => {
  await assert.rejects(() => runPipeline({ config: { stages: [{ id: 'a', skill: 'a' }] }, userInput: 'go' }), TypeError);
});

test('runDesignScaleDecision returns SCALE_UP', async () => {
  const runBatch = async ({ phase }) => {
    if (phase === 'pilot') return { ok: true };
    return { hits: 10, evaluated: 570, pessimisticGpuHours: 100 };
  };
  const res = await runDesignScaleDecision({ designConfig: {}, runBatch });
  assert.equal(res.verdict, 'SCALE_UP');
});

test('runDesignScaleDecision ITERATE on pilot failure', async () => {
  const runBatch = async () => ({ ok: false });
  const res = await runDesignScaleDecision({ designConfig: {}, runBatch });
  assert.equal(res.verdict, 'ITERATE');
  assert.equal(res.reason, 'pilot-failed');
});

test('apply registers service and prompt section', () => {
  const provided = {};
  const sections = [];
  const ctx = {
    provide: (k, v) => { provided[k] = v; },
    systemPrompt: { section: (s) => sections.push(s) },
  };
  const svc = apply(ctx, {});
  assert.ok(provided.lptOrchestrator);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'lpt-orchestrator-policy');
  assert.equal(svc.config.stages.length, 4);
});

// ---------------------------------------------------------------------------------
// Real-agent driving (deterministic fake host: real event shapes, no model calls).
// ---------------------------------------------------------------------------------

function createFakeHost() {
  let listener = null;
  return {
    ctx: {
      on: (eventName, handler) => {
        assert.equal(eventName, 'session/event');
        listener = handler;
        return () => { listener = null; };
      },
    },
    emit: (session, event) => {
      if (listener) listener(session, event);
    },
    hasListener: () => listener !== null,
  };
}

function createFakeAgent(host, scripts) {
  const session = { id: 'fake-session' };
  const prompts = [];
  const steps = [];
  let idle = Promise.resolve();
  let cancelledTurn = false;
  const agent = {
    session,
    prompts,
    steps,
    cancelled: [],
    followup(message) {
      prompts.push(message.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n'));
      const script = scripts.shift() ?? [];
      idle = new Promise((resolve) => {
        queueMicrotask(() => {
          for (const step of script) {
            const content = step.tool
              ? [{ type: 'tool-call', id: 'call-1', name: step.tool, arguments: '{}' }]
              : [{ type: 'text', text: step.text }];
            host.emit(session, { type: 'assistant/message', data: { message: { content }, usage: step.usage } });
            steps.push(step);
            // The real host runs the tool before requesting another model turn; a
            // cancelled turn never reaches the next request.
            if (cancelledTurn) break;
            if (step.tool) host.emit(session, { type: 'tool/result', data: { toolCallId: 'call-1', callId: 'call-1' } });
            if (cancelledTurn) break;
          }
          host.emit(session, {
            type: 'turn/end',
            data: { reason: cancelledTurn ? { kind: 'aborted', reason: { kind: 'user' } } : { kind: 'completed' } },
          });
          resolve();
        });
      });
    },
    async whenIdle() {
      await idle;
    },
    cancel(cause) {
      agent.cancelled.push(cause);
      cancelledTurn = true;
    },
  };
  return agent;
}

const twoStageConfig = (firstExtra = {}) => ({
  stages: [
    { id: 'target-selection', skill: 'target-selection', requiredHandoffFields: ['target', 'pdb'], ...firstExtra },
    { id: 'literature-analysis', skill: 'literature-analysis', requiredHandoffFields: ['target', 'pdb'] },
  ],
});

test('runStageOnAgent delivers the stage prompt and collects the report', async () => {
  const host = createFakeHost();
  const agent = createFakeAgent(host, [[
    { tool: 'bash' },
    { text: 'report\n```json\n{"target":"PD-L1","pdb":"4ZQK"}\n```' },
  ]]);
  const stage = buildStagePlan({}, 'go')[0];
  const out = await runStageOnAgent(stage, 'go', agent, host.ctx);
  assert.equal(out.interrupted, false);
  assert.equal(out.toolTurns, 1);
  assert.ok(out.report.includes('4ZQK'));
  assert.ok(agent.prompts[0].includes('target-selection'));
  assert.ok(agent.prompts[0].includes('go'));
  assert.equal(host.hasListener(), false, 'the stage must release its event subscription');
});

test('runPipeline drives stages on the real agent and chains the handoff JSON', async () => {
  const host = createFakeHost();
  const agent = createFakeAgent(host, [
    [
      { tool: 'bash' },
      { text: 'stage 1\n```json\n{"target":"PD-L1","pdb":"4ZQK"}\n```' },
    ],
    [
      { text: 'stage 2\n```json\n{"target":"PD-L1","pdb":"4ZQK","hotspots":["A:56"]}\n```' },
    ],
  ]);
  const res = await runPipeline({ agent, ctx: host.ctx, userInput: '设计阻断 PD-L1 的抑制剂', config: twoStageConfig() });
  assert.equal(res.status, 'completed');
  assert.deepEqual(res.results.map((r) => r.id), ['target-selection', 'literature-analysis']);
  assert.equal(res.results[0].toolTurns, 1);
  assert.equal(agent.prompts.length, 2);
  assert.ok(agent.prompts[0].includes('设计阻断 PD-L1 的抑制剂'));
  assert.ok(agent.prompts[1].includes('literature-analysis'));
  assert.ok(agent.prompts[1].includes('"target":"PD-L1"'));
  assert.ok(agent.prompts[1].includes('4ZQK'));
  assert.deepEqual(res.finalHandoff, { target: 'PD-L1', pdb: '4ZQK', hotspots: ['A:56'] });
});

test('runPipeline stops at the tool-turn budget before requesting a report', async () => {
  const host = createFakeHost();
  const agent = createFakeAgent(host, [[
    { tool: 'bash' },
    { text: '不应被采纳的阶段报告。' },
  ]]);
  const res = await runPipeline({ agent, ctx: host.ctx, userInput: 'go', config: twoStageConfig({ maxToolTurns: 1 }) });
  assert.equal(res.status, 'interrupted');
  assert.equal(res.reason, 'turn-limit');
  assert.equal(res.results.length, 0);
  assert.equal(res.completed.size, 0);
  assert.equal(agent.prompts.length, 1, 'the downstream stage must never start');
  assert.equal(agent.steps.length, 1, 'the budget-exhausting tool turn is the last model step of the stage');
  assert.equal(agent.steps[0].tool, 'bash');
  assert.equal(agent.cancelled.length, 1, 'the in-flight turn is cancelled instead of requesting another model turn');
  assert.deepEqual(agent.cancelled[0], { kind: 'user' });
});

test('runPipeline cancels a turn that wants another tool after the token budget', async () => {
  const host = createFakeHost();
  const agent = createFakeAgent(host, [[
    { tool: 'bash', usage: { totalTokens: 150000 } },
    { tool: 'bash' },
  ]]);
  const res = await runPipeline({ agent, ctx: host.ctx, userInput: 'go', config: twoStageConfig() });
  assert.equal(res.status, 'interrupted');
  assert.equal(res.reason, 'token-limit');
  assert.equal(agent.steps.length, 1, 'the extra tool call is never executed');
  assert.equal(agent.cancelled.length, 1);
  assert.deepEqual(agent.cancelled[0], { kind: 'user' });
});

test('runPipeline interrupts a stage that exceeds its token ceiling', async () => {
  const host = createFakeHost();
  const agent = createFakeAgent(host, [[
    { text: 'too many tokens', usage: { inputTokens: 150000, outputTokens: 1 } },
  ]]);
  const res = await runPipeline({ agent, ctx: host.ctx, userInput: 'go', config: twoStageConfig() });
  assert.equal(res.status, 'interrupted');
  assert.equal(res.reason, 'token-limit');
  assert.equal(res.results.length, 0);
});

test('runPipeline with a real agent stops before the downstream stage on an invalid handoff', async () => {
  const host = createFakeHost();
  const agent = createFakeAgent(host, [[
    { text: 'stage 1\n```json\n{"target":"PD-L1"}\n```' },
  ]]);
  const res = await runPipeline({ agent, ctx: host.ctx, userInput: 'go', config: twoStageConfig() });
  assert.equal(res.status, 'handoff-invalid');
  assert.deepEqual(res.missing, ['pdb']);
  assert.equal(res.results.length, 0);
  assert.equal(agent.prompts.length, 1);
});

test('service per-call config overrides the installed default config', async () => {
  const host = createFakeHost();
  const agent = createFakeAgent(host, [
    [{ text: '```json\n{"target":"PD-L1","pdb":"4ZQK"}\n```' }],
    [{ text: '```json\n{"target":"PD-L1","pdb":"4ZQK","done":true}\n```' }],
  ]);
  const sections = [];
  const svc = apply(
    { provide: () => {}, systemPrompt: { section: (s) => sections.push(s) }, on: host.ctx.on },
    { stages: [{ id: 'only-default', skill: 'only-default' }] },
  );
  const res = await svc.runPipeline({ agent, userInput: 'go', config: twoStageConfig() });
  assert.equal(res.status, 'completed');
  assert.deepEqual(res.results.map((r) => r.id), ['target-selection', 'literature-analysis']);
  assert.equal(agent.prompts.length, 2);
  assert.equal(svc.buildStagePlan('go').length, 1, 'the installed default plan is unchanged');
  assert.equal(svc.buildStagePlan('go', twoStageConfig()).length, 2, 'an explicit plan override is honoured');
});

test('service exposes the declared orchestration methods', () => {
  const provided = {};
  const svc = apply({ provide: (k, v) => { provided[k] = v; }, systemPrompt: { section: () => {} } }, {});
  for (const method of ['buildStagePlan', 'runPipeline', 'runDesignScaleDecision', 'extractHandoff', 'validateHandoff', 'calibrationVerdict', 'evaluateLoopBudget']) {
    assert.equal(typeof svc[method], 'function', `${method} must be a function`);
  }
  assert.equal(provided.lptOrchestrator, svc);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.agents, 'ctx.agents must exist');
  assert.equal(typeof ctx.agents.create, 'function', 'native agents.create must remain available');
  assert.equal(typeof ctx.agents.resume, 'function', 'native agents.resume must remain available');

  const svc = ctx.reflect.get('lptOrchestrator');
  assert.ok(svc && typeof svc === 'object', 'the installed service must be resolvable through ctx.reflect.get');
  for (const method of ['buildStagePlan', 'runPipeline', 'runDesignScaleDecision', 'extractHandoff', 'validateHandoff', 'calibrationVerdict', 'evaluateLoopBudget']) {
    assert.equal(typeof svc[method], 'function', `service.${method} must be a function`);
  }

  const plan = svc.buildStagePlan('design inhibitors');
  assert.equal(plan.length, 4);
  assert.equal(plan[0].userPrompt, 'design inhibitors');

  const verdict = svc.calibrationVerdict({ hits: 0, evaluated: 570, pessimisticGpuHours: 10, budgetGpuHours: 120, productionAim: 50 });
  assert.equal(verdict.verdict, 'STOP');

  // Rejection path: invalid handoff must throw.
  let threw = false;
  try {
    svc.extractHandoff('no json');
  } catch {
    threw = true;
  }
  assert.equal(threw, true, 'extractHandoff must reject reports without a handoff');

  // Rejection path: invalid config must throw.
  let cfgThrew = false;
  try {
    normalizeConfig({ stages: [] });
  } catch {
    cfgThrew = true;
  }
  assert.equal(cfgThrew, true, 'normalizeConfig must reject empty stages');

  // The bounded-stage policy must reach the real assembled system prompt.
  if (ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function') {
    const assembled = await ctx.systemPrompt.assemble({});
    const sections = assembled?.sections ?? [];
    const policy = sections.find((s) => /lpt-orchestrator/i.test(String(s?.name ?? '')) || /bounded[- ]stage/i.test(String(s?.text ?? '')));
    assert.ok(policy, 'the bounded-stage policy section must be present in the assembled system prompt');
  }

  // The extension must keep the native factory: a created agent still exposes the SDK surface.
  const handle = await ctx.agents.create({ sessionId: `lpt-orchestrator-selfcheck-${Date.now()}`, meta: { cwd: process.cwd() } });
  try {
    assert.ok(handle && handle.agent, 'native create must return { agent, dispose }');
    for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
      assert.equal(typeof handle.agent[method], 'function', `native agent.${method} must exist`);
    }
    assert.ok(handle.agent.session, 'the agent must own a real session');
  } finally {
    if (handle && typeof handle.dispose === 'function') await handle.dispose();
  }
}