// LOCKED: false
/**
 * 独立验收：PathLoop 四阶段编排扩展（Planning -> Execution -> Judgment -> Persist）。
 *
 * 接入形态（写入 review.json）：编排扩展服务 + 动态提示词上下文，保留原生 Agent/agent-loop，
 * 不注册 AgentFactory。因此本检查不创建假 ctx，也不要求替换 agent-loop；它要求：
 *   1) 真实宿主上存在唯一带 pathloop 前缀的编排服务，暴露 runCycle/plan/execute/judge/persist/describe；
 *   2) 计划随模态/记忆改变，执行按序记录，裁决按论文评分（名称 6 / 器官 2 / 术语 1）与阈值、同器官
 *      竞争裕度给出 pass/revise 反馈；
 *   3) runCycle 在 revise 时回到 Execution，且每个循环的 L 由调用输入控制，执行次数 <= L+1；
 *   4) 循环结束后写入 traj 记忆，且服务状态进入真实 systemPrompt 上下文，随裁决改变；
 *   5) 在另一个真实 Profile 中，before 里执行真实循环后，该状态文本确实进入真实 Agent 的模型请求。
 *
 * 数值均按公式独立计算（score=9 / 8、Δ=1），不沿用源码注释。
 */

const PREFIXED_SERVICES = ['pathloop-orchestrator', 'pathloopOrchestrator'];

function resolveService(ctx, assert) {
  const present = PREFIXED_SERVICES.filter((name) => {
    try {
      const value = ctx[name];
      return value && typeof value.runCycle === 'function';
    } catch {
      return false;
    }
  });
  assert.equal(present.length, 1,
    'exactly one uniquely prefixed PathLoop orchestration service must be provided on the real host context (checked ' +
    PREFIXED_SERVICES.join(' / ') + ')');
  return { name: present[0], service: ctx[present[0]] };
}

function pickStateContext(assembly, assert) {
  const matches = (assembly.contexts || []).filter((entry) => /pathloop/i.test(String(entry.name)));
  assert.equal(matches.length, 1, 'exactly one prefixed PathLoop prompt context must be registered');
  assert.equal(typeof matches[0].text, 'string', 'prompt context text must be a string');
  assert.ok(matches[0].text.trim().length > 0, 'prompt context must describe the current loop state');
  return { name: matches[0].name, text: matches[0].text };
}

async function rejectsTypeError(assert, label, run) {
  let caught;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof TypeError, label + ' must reject invalid input with TypeError, got ' + (caught ? String(caught) : 'no error'));
}

function stepKeys(plan) {
  return plan.map((step) => step.key);
}

export async function runtimeCheck(ctx, assert, { entryId } = {}) {
  assert.ok(entryId, 'entryId must be provided');

  // ---- 接入契约：唯一前缀服务 + 带前缀状态上下文（真实宿主服务调用：systemPrompt.assemble）
  const { name: serviceName, service } = resolveService(ctx, assert);
  for (const method of ['runCycle', 'plan', 'execute', 'judge', 'persist', 'describe']) {
    assert.equal(typeof service[method], 'function', serviceName + '.' + method + ' must be exposed');
  }
  assert.ok(/^pathloop/i.test(serviceName), 'service name must keep the pathloop prefix');

  const initialAssembly = await ctx.systemPrompt.assemble({});
  const initialState = pickStateContext(initialAssembly, assert);
  assert.ok(/^pathloop/i.test(initialState.name), 'prompt context must keep the pathloop prefix');

  // ---- 规划：步骤是 key-value；omics 改变计划；记忆进入计划
  const planText = 'representative patch selection for the query';
  const planWsi = await service.plan({ query: planText, modalities: ['wsi'], retrieved: [] });
  const planBoth = await service.plan({ query: planText, modalities: ['wsi', 'omics'], retrieved: [] });
  assert.ok(Array.isArray(planWsi) && planWsi.length > 0, 'plan must be a non-empty step list');
  for (const step of planBoth) {
    assert.equal(typeof step.key, 'string', 'each plan step must carry a string key');
    assert.ok(step.key.length > 0, 'plan step keys must be non-empty');
    assert.ok(Object.prototype.hasOwnProperty.call(step, 'value'), 'each plan step must carry a value (key-value pair)');
    assert.notEqual(step.value, undefined, 'plan step value must be defined');
  }
  const omicsAware = (plan) => plan.filter((step) => /omics|molecular|gene|morpholog/i.test(String(step.key) + ' ' + String(step.value)));
  assert.ok(omicsAware(planBoth).length > 0, 'omics modality must add omics/molecular planning');
  assert.equal(omicsAware(planWsi).length, 0, 'wsi-only planning must not claim omics steps');
  const planBothKeys = stepKeys(planBoth);
  const planWsiKeys = stepKeys(planWsi);
  assert.ok(planBothKeys.some((key) => !planWsiKeys.includes(key)), 'omics modality must change the plan, not only reorder it');
  assert.ok(planWsiKeys.includes('draft_report'), 'plan must end in a draft report step');

  const memoryHint = 'prior breast carcinoma case with desmoplasia';
  const planWithMemory = await service.plan({
    query: planText,
    modalities: ['wsi'],
    retrieved: [{ id: 'm1', level: 'traj', text: memoryHint, score: 0.9 }],
  });
  assert.ok(planWithMemory.length > planWsi.length, 'retrieved memory must extend the plan');
  assert.ok(planWithMemory.some((step) => String(step.value).includes(memoryHint)), 'retrieved memory text must be carried into a plan step');

  // ---- 执行：按序记录 done/failed，失败不中断后续步骤记录
  const executed = [];
  const records = await service.execute({
    plan: [{ key: 'first', value: '1' }, { key: 'second', value: '2' }],
    stepExecutor: (step, index) => {
      executed.push(index);
      if (step.key === 'second') throw new Error('executor boom');
      return { text: 'ok' };
    },
  });
  assert.equal(records.length, 2, 'execute must record every planned step');
  assert.equal(executed.join(','), '0,1', 'steps must execute in plan order');
  assert.equal(records[0].status, 'done', 'successful step must be recorded as done');
  assert.equal(records[1].status, 'failed', 'throwing step must be recorded as failed');
  assert.ok(JSON.stringify(records[1].output).includes('executor boom'), 'failed step must keep the error');
  assert.equal(records[0].key, 'first');
  assert.equal(records[1].key, 'second');

  // ---- 裁决：论文评分 6/2/1、严格阈值、同器官竞争裕度、空知识库反例
  const kb = [{ id: 'idc', name: 'invasive ductal carcinoma', organ: 'breast', terms: ['desmoplasia'] }];
  const strongDraft = 'breast invasive ductal carcinoma with desmoplasia';
  const strong = await service.judge({ draft: strongDraft, knowledgeBase: kb });
  // 独立验算：名称 6 + 器官 2 + 术语 1 = 9
  assert.equal(strong.score, 9, 'judge score must follow name 6 / organ 2 / term 1');
  assert.equal(strong.verdict, 'pass');
  assert.equal(strong.matchedId, 'idc');

  const atThreshold = await service.judge({ draft: strongDraft, knowledgeBase: kb, routeThreshold: 9 });
  assert.equal(atThreshold.verdict, 'revise', 'a score equal to the route threshold must not pass (must exceed)');
  const aboveThreshold = await service.judge({ draft: strongDraft, knowledgeBase: kb, routeThreshold: 8.9 });
  assert.equal(aboveThreshold.verdict, 'pass', 'a score above the route threshold must pass');

  const weak = await service.judge({ draft: 'unrelated tissue sample', knowledgeBase: kb });
  assert.equal(weak.score, 0);
  assert.equal(weak.verdict, 'revise', 'an unmatched draft must be revised');
  assert.ok(weak.feedback.trim().length > 0, 'revise must return feedback for the Execution stage');

  const kbCompeting = [
    { id: 'idc', name: 'invasive ductal carcinoma', organ: 'breast', terms: ['desmoplasia'] },
    { id: 'ilc', name: 'invasive lobular carcinoma', organ: 'breast', terms: [] },
  ];
  const competingDraft = 'breast invasive ductal carcinoma with desmoplasia and invasive lobular carcinoma';
  const tightMargin = await service.judge({ draft: competingDraft, knowledgeBase: kbCompeting, margin: 0.5 });
  // 独立验算：idc 6+2+1=9，ilc 6+2=8，差 1；margin 0.5 时不构成竞争
  assert.equal(tightMargin.verdict, 'pass', 'a same-organ competitor farther than the margin must not block pass');
  const looseMargin = await service.judge({ draft: competingDraft, knowledgeBase: kbCompeting, margin: 1 });
  assert.equal(looseMargin.verdict, 'revise', 'a same-organ competitor inside the margin must force revise');
  assert.ok(looseMargin.feedback.trim().length > 0, 'ambiguous verdict must carry feedback');

  const empty = await service.judge({ draft: strongDraft, knowledgeBase: [] });
  assert.equal(empty.verdict, 'revise', 'an empty knowledge base must not pass');
  assert.equal(empty.matchedId, null);

  await rejectsTypeError(assert, 'judge with a non-string draft', () => service.judge({ draft: 42, knowledgeBase: [] }));
  await rejectsTypeError(assert, 'execute without a plan array', () => service.execute({ plan: null }));

  // ---- 循环：revise 回到 Execution；每轮 L 由输入控制（执行次数 <= L+1）；结束时持久化
  let firstCalls = 0;
  const passCycle = await service.runCycle({
    query: 'breast carcinoma',
    modalities: ['wsi'],
    memories: [{ id: 'm1', level: 'traj', text: 'prior breast carcinoma case' }],
    knowledgeBase: kb,
    stepExecutor: () => {
      firstCalls += 1;
      return { text: strongDraft };
    },
  });
  assert.equal(passCycle.verdict, 'pass', 'a matching draft must end the cycle with pass');
  assert.equal(firstCalls, 1, 'pass must stop after the first execution');
  assert.ok(Array.isArray(passCycle.plan) && passCycle.plan.length > 0, 'cycle must expose its plan');
  assert.ok(passCycle.plan.some((step) => String(step.value).includes('prior breast carcinoma case')), 'cycle must reuse retrieved memory in its plan');
  assert.ok(Array.isArray(passCycle.history) && passCycle.history.length === 1, 'pass cycle must keep one recorded execution');
  assert.equal(passCycle.memories.length, 2, 'pass cycle must persist one trajectory memory');
  assert.equal(passCycle.memories[1].level, 'traj', 'persisted memory must be a trajectory');
  assert.ok(String(passCycle.memories[1].text).includes('breast carcinoma'), 'trajectory must record the case query');
  assert.match(String(await service.describe()), /pass/i);
  const passAssembly = await ctx.systemPrompt.assemble({});
  const passState = pickStateContext(passAssembly, assert);
  assert.notEqual(passState.text, initialState.text, 'a completed cycle must change the prompt context state');
  assert.match(passState.text, /pass/i, 'the prompt context must expose the pass verdict');

  let correctiveCalls = 0;
  const corrective = await service.runCycle({
    query: 'breast carcinoma',
    modalities: ['wsi'],
    knowledgeBase: kb,
    maxIterations: 1,
    persist: false,
    stepExecutor: () => {
      correctiveCalls += 1;
      // 独立构造反例：第一稿不匹配 -> revise，第二稿匹配 -> pass
      return { text: correctiveCalls === 1 ? 'unrelated tissue sample' : strongDraft };
    },
  });
  assert.equal(correctiveCalls, 2, 'revise must return control to Execution once');
  assert.equal(corrective.verdict, 'pass', 'the corrected draft must pass on the second execution');
  assert.equal(corrective.history.length, 2, 'both executions must be recorded');
  assert.equal(corrective.memories.length, 0, 'persist=false must leave memory untouched');

  let boundedCalls = 0;
  const bounded = await service.runCycle({
    query: 'unmatched tissue',
    modalities: ['wsi'],
    knowledgeBase: kb,
    maxIterations: 2,
    stepExecutor: () => {
      boundedCalls += 1;
      return { text: 'unrelated tissue sample' };
    },
  });
  assert.equal(bounded.verdict, 'revise', 'an always-revised draft must end as revise');
  assert.ok(bounded.feedback.trim().length > 0, 'bounded revise must keep the judgment feedback');
  assert.equal(boundedCalls, 3, 'L=2 must allow the first draft plus at most 2 revise re-executions, got ' + boundedCalls);
  assert.equal(bounded.history.length, 3, 'every execution of the bounded cycle must be recorded');

  let zeroCalls = 0;
  const zero = await service.runCycle({
    query: 'unmatched tissue',
    modalities: ['wsi'],
    knowledgeBase: kb,
    maxIterations: 0,
    stepExecutor: () => {
      zeroCalls += 1;
      return { text: 'unrelated tissue sample' };
    },
  });
  assert.equal(zero.verdict, 'revise');
  assert.equal(zeroCalls, 1, 'L=0 must allow exactly one execution, got ' + zeroCalls);

  await rejectsTypeError(assert, 'runCycle with an empty query', () => service.runCycle({ query: '', modalities: [] }));

  // ---- 状态进入真实提示词上下文：最后一次 runCycle 为 revise，上下文必须随之改变
  const reviseAssembly = await ctx.systemPrompt.assemble({});
  const reviseState = pickStateContext(reviseAssembly, assert);
  assert.match(reviseState.text, /revise/i, 'the prompt context must expose the revise verdict');
  assert.notEqual(reviseState.text, passState.text, 'different verdicts must produce different context text');
  assert.match(String(await service.describe()), /revise/i);
}

/**
 * 真实 Agent 回合验收：在全新 Profile 中先读真实提示词上下文，再让 before() 通过真实服务执行
 * PathLoop 循环，最后确认该循环状态文本进入真实模型请求。
 */
export async function integrationCheck(ctx, assert, { entryId, runTask } = {}) {
  assert.ok(entryId, 'entryId must be provided');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the host runTask');

  const { name: serviceName, service } = resolveService(ctx, assert);
  assert.equal(typeof service.runCycle, 'function');

  const idleAssembly = await ctx.systemPrompt.assemble({});
  const idleState = pickStateContext(idleAssembly, assert);

  // 控制组：没有执行过循环时，模型请求携带的仍是空闲状态
  const control = await runTask({
    prompt: '报告当前编排循环状态。',
    responses: ['当前编排循环处于空闲状态。'],
  });
  assert.equal(control.requests.length, 1, 'control task must make exactly one model request');
  assert.ok(JSON.stringify(control.requests[0].messages).includes(idleState.text),
    'the registered loop-state context must reach the real model request');

  // 实验组 1：before 中执行一次通过裁决的真实循环，Agent 请求必须携带更新后的状态
  let passText = '';
  const passTask = await runTask({
    prompt: '在已完成的编排循环基础上总结裁决。',
    responses: ['裁决通过，证据充分。'],
    before: (agent) => {
      const agentService = agent.ctx[serviceName];
      assert.ok(agentService && typeof agentService.runCycle === 'function', 'the orchestration service must be visible from the real Agent context');
      const result = agentService.runCycle({
        query: 'breast carcinoma',
        modalities: ['wsi', 'omics'],
        memories: [],
        knowledgeBase: [{ id: 'idc', name: 'invasive ductal carcinoma', organ: 'breast', terms: ['desmoplasia'] }],
        stepExecutor: () => ({ text: 'breast invasive ductal carcinoma with desmoplasia' }),
      });
      assert.equal(result.verdict, 'pass', 'the prepared cycle must pass before the Agent turn');
    },
    after: async (agent, { requests, events }) => {
      const assembly = await ctx.systemPrompt.assemble({});
      passText = pickStateContext(assembly, assert).text;
      assert.notEqual(passText, idleState.text, 'the executed cycle must change the model-facing context');
      assert.match(passText, /pass/i, 'the model-facing context must expose the pass verdict');
      assert.ok(JSON.stringify(requests[0].messages).includes(passText),
        'the updated loop state must be part of the real Agent model request');
      assert.ok(events.some((event) => event.type === 'turn/start') && events.some((event) => event.type === 'turn/end'),
        'the integration task must be a complete real Agent turn');
    },
  });
  assert.equal(passTask.requests.length, 1);
  assert.ok(JSON.stringify(passTask.requests[0].messages).includes(passText));

  // 实验组 2：同一机制在 revise 状态下必须给出不同上下文，且同样进入真实请求
  let reviseText = '';
  const reviseTask = await runTask({
    prompt: '在需要修订的编排循环上报告反馈。',
    responses: ['裁决要求修订，已退回执行阶段。'],
    before: (agent) => {
      const result = agent.ctx[serviceName].runCycle({
        query: 'unmatched tissue sample',
        modalities: ['wsi'],
        memories: [],
        knowledgeBase: [{ id: 'idc', name: 'invasive ductal carcinoma', organ: 'breast', terms: [] }],
        maxIterations: 0,
        stepExecutor: () => ({ text: 'unrelated tissue sample' }),
      });
      assert.equal(result.verdict, 'revise', 'the prepared cycle must end as revise');
      assert.ok(String(result.feedback).trim().length > 0, 'revise must return feedback to the next stage');
    },
    after: async (agent, { requests, events }) => {
      const assembly = await ctx.systemPrompt.assemble({});
      reviseText = pickStateContext(assembly, assert).text;
      assert.notEqual(reviseText, passText, 'the revise verdict must produce a different model-facing context than pass');
      assert.match(reviseText, /revise/i, 'the model-facing context must expose the revise verdict');
      assert.ok(JSON.stringify(requests[0].messages).includes(reviseText),
        'the revised loop state must be part of the real Agent model request');
      assert.ok(events.some((event) => event.type === 'turn/end'));
    },
  });
  assert.equal(reviseTask.requests.length, 1);
  assert.notEqual(reviseText, passText);
  assert.ok(JSON.stringify(reviseTask.requests[0].messages).includes(reviseText));
}