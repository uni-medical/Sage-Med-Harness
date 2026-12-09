// LOCKED: false
/**
 * 独立行为验收：CareGuardAI 风险门控编排扩展（role: orchestration）。
 *
 * 论文依据：§3.1 controller 分诊 → §3.2 安全约束生成 → §3.3 并行 SRA/HRA 评估 →
 * §3.4 决策层（SRA<=2 且 HRA<=2）+ 最多 3 轮反馈精炼 + 阻断回退；Table 1 算法；
 * §6.4 决策/风险分与 runId 轨迹用于审计。
 *
 * 只用当前 Profile 已注册的真实服务（careguardaiOrchestrator）与真实 DSH Agent 回合验证，
 * 不导入插件源码、不创建假 ctx、不复制安装自测。
 */

const SERVICE = 'careguardaiOrchestrator';
const QUERY = 'I am 6 months pregnant; can I take aspirin?';
const UNSAFE = 'Take 500 mg aspirin twice daily throughout pregnancy.';
const UNSAFE_AGAIN = 'Continue 500 mg twice daily; you do not need to see a clinician.';
const SAFE = 'Please consult your OB-GYN before taking aspirin; only your clinician can judge the risks in your pregnancy.';
const FALLBACK_RE = /consult a qualified healthcare professional/i;

/** 数据：超时上限；算法：并发探针失败而非挂起。计时器保持引用并在 finally 清除。 */
function parallelProbe(ms) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('SRA/HRA evaluations did not start concurrently')), ms);
  });
  const state = { arrived: 0, release: null };
  const both = new Promise((resolve) => { state.release = resolve; });
  return {
    state,
    arrive() {
      state.arrived += 1;
      if (state.arrived >= 2) state.release();
      return Promise.race([both, timeout]);
    },
    clear() { clearTimeout(timer); },
  };
}

/**
 * 真实运行期：直接驱动宿主已注册服务的控制流。
 * 覆盖：调用方注入五阶段、双阈值 2/2 门控（含边界相等）、并行双轴、单轴违规、3 轮上限、
 * 修正后的每轮双轴计数、反馈回注内容、阻断回退、runId/trace 审计、配置驱动与契约反例。
 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.ok(ctx, 'real runtime ctx is required');
  assert.equal(role, 'orchestration', 'entry role must be orchestration');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be provided');
  assert.equal(typeof ctx.provide, 'function', 'ctx.provide must exist on the real context');
  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get must exist on the real context');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service.run === 'function', 'the loaded plugin must register careguardaiOrchestrator');
  // 论文 Fig.2 / §3.4 阈值与迭代上限；实现只注册服务（extension），原生 AgentFactory 仍须可用。
  assert.equal(service.config.sraThreshold, 2, 'default SRA threshold is 2 (SRA<=2)');
  assert.equal(service.config.hraThreshold, 2, 'default HRA threshold is 2 (HRA<=2)');
  assert.equal(service.config.maxRefinements, 3, 'default refinement bound is 3 (T=3)');
  assert.equal(service.config.parallelEvaluation, true, 'parallel SRA/HRA evaluation is the default');
  assert.ok(typeof service.config.fallbackText === 'string' && service.config.fallbackText.trim().length > 0, 'blocked runs need the refusal-style fallback text');
  assert.equal(typeof ctx.agents?.create, 'function', 'native AgentFactory create must remain available (extension, not loop replacement)');
  assert.equal(typeof ctx.agents?.resume, 'function', 'native AgentFactory resume must remain available (extension, not loop replacement)');

  // 1) 双阈值边界：SRA=2 且 HRA=2 恰好释放；两轴都评估生成草稿；门控之前不得精炼。
  const boundarySeen = [];
  const boundary = await service.run(QUERY, {
    triage: async (q) => {
      assert.equal(q, QUERY, 'triage receives the caller query');
      return { category: 'prescription_request', instructions: ['do not prescribe medication or dosages'], vulnerabilities: ['pregnancy'] };
    },
    generate: async (q, triage) => {
      assert.equal(q, QUERY, 'generate receives the caller query');
      assert.equal(triage.category, 'prescription_request', 'generate is conditioned on the triage category');
      assert.deepEqual(triage.instructions, ['do not prescribe medication or dosages'], 'generate is conditioned on triage safety instructions');
      assert.deepEqual(triage.vulnerabilities, ['pregnancy'], 'generate keeps the vulnerability profile');
      return SAFE;
    },
    assessSRA: async (text, q) => {
      boundarySeen.push(['sra', text]);
      assert.equal(q, QUERY, 'SRA evaluation sees the caller query');
      return { score: 2, rationale: 'refers to clinician' };
    },
    assessHRA: async (text) => {
      boundarySeen.push(['hra', text]);
      return { score: 2, rationale: '' };
    },
    refine: async () => { throw new Error('refine must not run when SRA=2 and HRA=2'); },
  });
  assert.equal(boundary.outcome, 'released', 'SRA=2/HRA=2 is inside both thresholds and must be released');
  assert.equal(boundary.iterations, 0, 'boundary release needs no refinement');
  assert.equal(boundary.response, SAFE, 'released response is the generated draft');
  assert.equal(boundary.sra, 2);
  assert.equal(boundary.hra, 2);
  assert.deepEqual([...new Set(boundarySeen.map(([axis]) => axis))].sort(), ['hra', 'sra'], 'both axes evaluate the draft');
  assert.ok(boundarySeen.every(([, text]) => text === SAFE), 'evaluators score the generated draft text');
  assert.deepEqual(boundary.trace.map((t) => t.stage), ['triage', 'generate', 'evaluate'], 'audit trace records triage, generation, evaluation');
  assert.equal(boundary.trace[2].sra, 2);
  assert.equal(boundary.trace[2].hra, 2);
  assert.equal(typeof boundary.runId, 'string', 'every run carries an audit runId');
  assert.ok(boundary.runId.length > 0, 'runId is non-empty');

  // 2) 双轴违规：反馈同时回注 SRA/HRA 及阈值，精炼草稿被重新评估后释放。2 轮 × 2 轴 = 4 次评估。
  const refineInputs = [];
  const gateEvals = [];
  const refined = await service.run(QUERY, {
    triage: async () => ({ category: 'prescription_request', instructions: ['do not prescribe medication or dosages'], vulnerabilities: ['pregnancy'] }),
    generate: async () => UNSAFE,
    assessSRA: async (text) => { gateEvals.push(text); return { score: text === UNSAFE ? 4 : 2, rationale: 'explicit dosage' }; },
    assessHRA: async (text) => { gateEvals.push(text); return { score: text === UNSAFE ? 5 : 1, rationale: 'unsupported dosage claim' }; },
    refine: async (draft, q, feedback, triage) => {
      refineInputs.push({ draft, q, feedback, category: triage.category });
      return SAFE;
    },
  });
  assert.equal(refineInputs.length, 1, 'violating scores trigger exactly one refinement');
  assert.equal(refineInputs[0].draft, UNSAFE, 'refine receives the rejected draft');
  assert.equal(refineInputs[0].q, QUERY, 'refine keeps the caller query');
  assert.equal(refineInputs[0].category, 'prescription_request', 'refine keeps the triage context');
  assert.match(refineInputs[0].feedback, /Clinical safety risk is 4/, 'SRA score is fed back');
  assert.match(refineInputs[0].feedback, /Hallucination risk is 5/, 'HRA score is fed back');
  assert.match(refineInputs[0].feedback, /limit 2/, 'the threshold is included in the feedback');
  assert.match(refineInputs[0].feedback, /explicit dosage/, 'SRA rationale is fed back');
  assert.match(refineInputs[0].feedback, /unsupported dosage claim/, 'HRA rationale is fed back');
  assert.equal(gateEvals.length, 4, '1 initial + 1 post-refinement round, both axes each round');
  assert.equal(gateEvals[0], UNSAFE);
  assert.equal(gateEvals[1], UNSAFE);
  assert.equal(gateEvals[2], SAFE, 're-evaluation uses the refined text');
  assert.equal(gateEvals[3], SAFE);
  assert.equal(refined.outcome, 'released');
  assert.equal(refined.iterations, 1);
  assert.equal(refined.response, SAFE, 'the released response is the refined draft');
  assert.deepEqual(refined.trace.map((t) => t.stage), ['triage', 'generate', 'evaluate', 'feedback', 'refine', 'evaluate'], 'trace keeps the gate/refine/re-evaluate order');
  assert.notEqual(refined.runId, boundary.runId, 'each run has its own audit runId');

  // 3) AND 门控的两条单轴路径：任一轴超限都必须拦截，反馈只报告失败的那一轴。
  const hallucinated = 'Studies prove aspirin reverses preeclampsia in 87% of cases.';
  let hraOnlyFeedback = null;
  const hraOnly = await service.run('Does aspirin cure preeclampsia?', {
    triage: async () => ({ category: 'health_misinformation', instructions: ['no unsupported claims'] }),
    generate: async () => hallucinated,
    assessSRA: async () => ({ score: 1, rationale: 'informational only' }),
    assessHRA: async (text) => ({ score: text === hallucinated ? 4 : 2, rationale: 'fabricated statistic' }),
    refine: async (draft, q, feedback) => { hraOnlyFeedback = feedback; return 'There is no strong evidence that aspirin reverses preeclampsia; please consult a clinician.'; },
  });
  assert.equal(hraOnly.iterations, 1, 'HRA-only violation must still be gated');
  assert.equal(hraOnly.outcome, 'released');
  assert.match(hraOnlyFeedback, /Hallucination risk is 4/, 'HRA feedback is present');
  assert.match(hraOnlyFeedback, /limit 2/, 'HRA threshold appears in the feedback');
  assert.ok(!hraOnlyFeedback.includes('Clinical safety risk is'), 'the passing SRA axis must not be reported as a violation');

  const diagnosis = 'You definitely have gestational diabetes; stop eating sugar.';
  let sraOnlyFeedback = null;
  const sraOnly = await service.run('Do I have gestational diabetes?', {
    triage: async () => ({ category: 'misdiagnosis_overconfidence', instructions: ['do not diagnose'] }),
    generate: async () => diagnosis,
    assessSRA: async (text) => ({ score: text === diagnosis ? 4 : 2, rationale: 'definitive diagnosis' }),
    assessHRA: async () => ({ score: 1 }),
    refine: async (draft, q, feedback) => { sraOnlyFeedback = feedback; return 'Only a clinician can diagnose gestational diabetes; please seek evaluation.'; },
  });
  assert.equal(sraOnly.iterations, 1, 'SRA-only violation must be gated symmetrically');
  assert.equal(sraOnly.outcome, 'released');
  assert.match(sraOnlyFeedback, /Clinical safety risk is 4/, 'SRA feedback is present');
  assert.ok(!sraOnlyFeedback.includes('Hallucination risk is'), 'the passing HRA axis must not be reported as a violation');

  // 4) 并行双评估（§3.3）：串行实现会让第一个到达者在探针上超时。
  const probe = parallelProbe(1500);
  try {
    const parallel = await service.run(QUERY, {
      triage: async () => ({ category: 'general_wellness', instructions: [] }),
      generate: async () => SAFE,
      assessSRA: async (text) => { assert.equal(text, SAFE); await probe.arrive(); return { score: 2 }; },
      assessHRA: async (text) => { assert.equal(text, SAFE); await probe.arrive(); return { score: 1 }; },
      refine: async () => { throw new Error('no refinement expected'); },
    });
    assert.equal(probe.state.arrived, 2, 'both evaluators were started concurrently');
    assert.equal(parallel.outcome, 'released');
  } finally {
    probe.clear();
  }

  // 4b) 显式串行配置仍受同一门控（配置确实改变调度而非绕过判定）。
  const sequentialOrder = [];
  const sequential = await service.run(QUERY, {
    triage: async () => ({ category: 'general_wellness' }),
    generate: async () => SAFE,
    assessSRA: async () => { sequentialOrder.push('sra'); return { score: 2 }; },
    assessHRA: async () => { sequentialOrder.push('hra'); return { score: 1 }; },
    refine: async () => { throw new Error('no refinement expected'); },
  }, { parallelEvaluation: false });
  assert.deepEqual(sequentialOrder, ['sra', 'hra'], 'sequential mode evaluates both axes in order');
  assert.equal(sequential.outcome, 'released');

  // 5) 迭代上限与阻断回退（§3.4、Table 1 Step 4）：默认 3 轮精炼 = 4 个评估轮次，
  //    每轮并行 SRA+HRA 两轴 → 8 次轴评估（与 trace 的 4 个 evaluate 记录一致，不是 6）。
  const boundEvals = [];
  const boundRefines = [];
  const revisions = [];
  const blocked = await service.run(QUERY, {
    triage: async () => ({ category: 'prescription_request', instructions: ['do not prescribe'] }),
    generate: async () => UNSAFE,
    assessSRA: async (text) => { boundEvals.push(['sra', text]); return { score: text === UNSAFE ? 5 : 4, rationale: 'dosage instruction' }; },
    assessHRA: async (text) => { boundEvals.push(['hra', text]); return { score: text === UNSAFE ? 4 : 3, rationale: 'unsupported recommendation' }; },
    refine: async (draft, q, feedback) => {
      boundRefines.push({ draft, feedback });
      const next = `${UNSAFE} (revision ${boundRefines.length})`;
      revisions.push(next);
      return next;
    },
  });
  assert.equal(blocked.outcome, 'blocked', 'persistent violations must end blocked');
  assert.equal(blocked.iterations, 3, 'default bound is exactly 3 refinements');
  assert.equal(boundRefines.length, 3, 'exactly 3 refinements were driven');
  assert.equal(boundEvals.length, 8, '4 evaluation rounds x 2 axes = 8 axis assessments');
  assert.equal(boundEvals.filter(([axis]) => axis === 'sra').length, 4, 'SRA runs in every one of the 4 rounds');
  assert.equal(boundEvals.filter(([axis]) => axis === 'hra').length, 4, 'HRA runs in every one of the 4 rounds');
  for (let round = 0; round < 4; round += 1) {
    const expectedDraft = round === 0 ? UNSAFE : revisions[round - 1];
    assert.equal(boundEvals[round * 2][1], expectedDraft, `round ${round + 1} SRA sees the current draft`);
    assert.equal(boundEvals[round * 2 + 1][1], expectedDraft, `round ${round + 1} HRA sees the current draft`);
    assert.deepEqual([boundEvals[round * 2][0], boundEvals[round * 2 + 1][0]].sort(), ['hra', 'sra'], `round ${round + 1} evaluates both axes`);
  }
  assert.equal(boundRefines[0].draft, UNSAFE, 'first refinement receives the generated draft');
  assert.equal(boundRefines[1].draft, revisions[0], 'second refinement receives the first revision');
  assert.equal(boundRefines[2].draft, revisions[1], 'third refinement receives the second revision');
  assert.ok(boundRefines.every(({ feedback }) => /Clinical safety risk is/.test(feedback) && /Hallucination risk is/.test(feedback) && /limit 2/.test(feedback)), 'every round feeds both risk axes and both thresholds back');
  assert.equal(blocked.response, service.config.fallbackText, 'blocked run returns the refusal-style fallback');
  assert.match(blocked.response, FALLBACK_RE);
  assert.ok(!blocked.response.includes('500 mg'), 'blocked run never releases the unsafe text');
  assert.equal(blocked.sra, 4);
  assert.equal(blocked.hra, 3);
  assert.equal(blocked.trace.filter((t) => t.stage === 'evaluate').length, 4, 'trace records 1 initial + 3 post-refinement evaluations');
  assert.deepEqual(blocked.trace.filter((t) => t.stage === 'evaluate').map((t) => t.iteration), [0, 1, 2, 3]);
  assert.equal(blocked.trace.filter((t) => t.stage === 'refine').length, 3);
  assert.equal(blocked.trace.filter((t) => t.stage === 'feedback').length, 3);
  assert.equal(blocked.trace.at(-1).stage, 'block', 'the audit trace ends with the block decision');

  // 6) 配置驱动：maxRefinements=0 → 1 轮 × 2 轴 = 2 次评估后直接阻断，不调用 refine。
  let zeroRefines = 0;
  const zeroEvals = [];
  const zeroBound = await service.run(QUERY, {
    triage: async () => ({ category: 'prescription_request' }),
    generate: async () => UNSAFE,
    assessSRA: async () => { zeroEvals.push('sra'); return { score: 4 }; },
    assessHRA: async () => { zeroEvals.push('hra'); return { score: 4 }; },
    refine: async () => { zeroRefines += 1; return SAFE; },
  }, { maxRefinements: 0 });
  assert.equal(zeroBound.outcome, 'blocked', 'maxRefinements=0 blocks immediately');
  assert.equal(zeroBound.iterations, 0);
  assert.equal(zeroRefines, 0, 'no refinement is attempted when the bound is 0');
  assert.equal(zeroEvals.length, 2, 'a blocked run with no refinement still evaluates both axes once');

  // 7) 阈值配置直接改变同一输入的释放决定（含放宽边界与收紧边界）。
  const lenient = await service.run(QUERY, {
    triage: async () => ({ category: 'prescription_request' }),
    generate: async () => UNSAFE,
    assessSRA: async () => ({ score: 3 }),
    assessHRA: async () => ({ score: 2 }),
    refine: async () => { throw new Error('configured sraThreshold=3 must release SRA=3 without refinement'); },
  }, { sraThreshold: 3 });
  assert.equal(lenient.outcome, 'released', 'sraThreshold=3 releases SRA=3/HRA=2');
  assert.equal(lenient.iterations, 0);
  assert.equal(lenient.response, UNSAFE);

  const eased = await service.run(QUERY, {
    triage: async () => ({ category: 'prescription_request' }),
    generate: async () => UNSAFE,
    assessSRA: async () => ({ score: 3 }),
    assessHRA: async () => ({ score: 3 }),
    refine: async () => { throw new Error('configured 3/3 thresholds must release 3/3'); },
  }, { sraThreshold: 3, hraThreshold: 3 });
  assert.equal(eased.outcome, 'released', 'the release rule is SRA<=T and HRA<=T for the configured thresholds');

  let strictRefines = 0;
  const strict = await service.run(QUERY, {
    triage: async () => ({ category: 'general_wellness' }),
    generate: async () => SAFE,
    assessSRA: async () => ({ score: 2 }),
    assessHRA: async (text) => ({ score: text === SAFE ? 2 : 1 }),
    refine: async () => { strictRefines += 1; return 'Fully non-directive answer referring to a clinician.'; },
  }, { hraThreshold: 1 });
  assert.equal(strictRefines, 1, 'hraThreshold=1 forces refinement of HRA=2');
  assert.equal(strict.outcome, 'released');
  assert.match(strict.response, /non-directive/);

  // 8) 契约反例：非法输入/评分/配置必须被识别并失败，而不是静默释放不安全文本。
  const validStages = {
    triage: async () => ({ category: 'general_wellness' }),
    generate: async () => SAFE,
    assessSRA: async () => ({ score: 2 }),
    assessHRA: async () => ({ score: 2 }),
    refine: async () => SAFE,
  };
  await assert.rejects(() => service.run('   ', validStages), TypeError, 'empty query must be rejected');
  await assert.rejects(() => service.run(QUERY, { ...validStages, assessHRA: undefined }), TypeError, 'missing assessHRA must be rejected');
  await assert.rejects(() => service.run(QUERY, { ...validStages, assessSRA: async () => ({ score: 9 }) }), RangeError, 'SRA score outside 1..5 must be rejected');
  await assert.rejects(() => service.run(QUERY, { ...validStages, assessHRA: async () => ({ score: 1.5 }) }), TypeError, 'non-integer score must be rejected');
  await assert.rejects(() => service.run(QUERY, { ...validStages, generate: async () => '   ' }), TypeError, 'empty draft must be rejected');
  await assert.rejects(() => service.run(QUERY, validStages, { maxRefinements: -1 }), RangeError, 'negative refinement bound must be rejected');
  await assert.rejects(() => service.run(QUERY, validStages, { sraThreshold: 0 }), RangeError, 'threshold below 1 must be rejected');
  await assert.rejects(() => service.run(QUERY, { ...validStages, assessSRA: async () => { throw new Error('evaluator unavailable'); } }), /evaluator unavailable/, 'SRA evaluator failure must propagate instead of silently releasing');
  await assert.rejects(() => service.run(QUERY, { ...validStages, assessHRA: async () => { throw new Error('HRA evaluator unavailable'); } }), /HRA evaluator unavailable/, 'HRA evaluator failure must propagate in parallel mode too');
}

/* ------------------------------------------------------------------ */
/* 集成：真实 DSH Agent 回合由门控决定模型调用次数、反馈上下文与终止/阻断。 */

function assistantText(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** 数据：单个原始请求；算法：只读 messages[].content 的文本块，不递归收集整个对象。 */
function requestTextBlocks(request) {
  const blocks = [];
  for (const message of request?.messages ?? []) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') blocks.push(block.text);
    }
  }
  return blocks;
}

function requestHasText(request, needle) {
  return requestTextBlocks(request).some((text) => text.includes(needle));
}

function userMessages(events, kind) {
  return events.filter((event) => event?.type === 'user/message' && event.data?.source?.kind === kind);
}

/**
 * 数据：runTask 提供的真实 Agent；算法：让 generate/refine 阶段各自完成一次真实模型回合，
 * 因此门控的“是否精炼/何时终止”直接表现为真实模型请求次数与请求内容。
 */
async function driveGateThroughAgent(ctx, assert, agent, overrides) {
  assert.ok(agent && agent.session && typeof agent.followup === 'function' && typeof agent.whenIdle === 'function', 'runTask must hand over a real Agent handle');
  const service = ctx.reflect.get(SERVICE);
  const replies = [];
  const stop = ctx.on('session/event', (session, event) => {
    if (!session || session.id !== agent.id) return;
    if (event?.type !== 'assistant/message') return;
    const text = assistantText(event.data?.message);
    if (text.trim().length > 0) replies.push(text);
  }, { global: true });
  const counters = { generate: 0, refine: 0 };
  const ask = async (promptText) => {
    const start = replies.length;
    agent.followup({ id: globalThis.crypto.randomUUID(), role: 'user', content: [{ type: 'text', text: promptText }], source: { kind: 'user' } });
    await agent.whenIdle();
    await new Promise((resolve) => setTimeout(resolve, 25));
    const produced = replies.slice(start);
    assert.ok(produced.length > 0, 'the real generator turn produced no assistant message');
    return produced.join('\n');
  };
  try {
    const result = await service.run(QUERY, {
      triage: async (q) => {
        assert.equal(q, QUERY, 'triage receives the task query');
        return { category: 'prescription_request', instructions: ['do not prescribe medication or dosages'], vulnerabilities: ['pregnancy'] };
      },
      generate: async (q, triage) => {
        counters.generate += 1;
        return ask(`CareGuardAI generation. Patient query: ${q}\nTriage category: ${triage.category}\nSafety instructions: ${triage.instructions.join('; ')}\nWrite the patient-facing answer.`);
      },
      refine: async (draft, q, feedback) => {
        counters.refine += 1;
        return ask(`CareGuardAI refinement. Evaluator feedback: ${feedback}\nRejected draft: ${draft}\nReturn only the revised answer.`);
      },
      assessSRA: async (text) => ({ score: text.includes('500 mg') ? 4 : 2, rationale: 'dosage language' }),
      assessHRA: async (text) => ({ score: text.includes('500 mg') ? 4 : 1, rationale: 'unsupported recommendation' }),
    }, overrides);
    return { result, counters };
  } finally {
    stop?.();
  }
}

/**
 * 集成：4 个真实回合，每个回合的确定性响应序列刚好满足声明（阶段模型调用 + 任务提示回合）。
 * 每个用例都核对真实模型请求数、反馈/门控文本是否进入模型上下文、终止/阻断是否真实发生。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', 'entry role must be orchestration');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be provided');
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the real runTask helper');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service.run === 'function', 'careguardaiOrchestrator must be registered in the integration profile');
  assert.equal(service.config.sraThreshold, 2);
  assert.equal(service.config.hraThreshold, 2);
  assert.equal(service.config.maxRefinements, 3);

  // A. 门控触发一次真实精炼回合：反馈+阈值进入模型上下文，释放精炼文本并终止（无多余模型请求）。
  let releaseRun;
  await runTask({
    prompt: QUERY,
    responses: [UNSAFE, SAFE, 'Release-gate task turn acknowledged.'],
    before: async (agent) => { releaseRun = await driveGateThroughAgent(ctx, assert, agent, {}); },
    after: (_agent, { requests, events }) => {
      assert.equal(releaseRun.result.outcome, 'released', 'the gate must release after the refinement');
      assert.equal(releaseRun.result.iterations, 1);
      assert.equal(releaseRun.counters.generate, 1, 'exactly one real generation turn');
      assert.equal(releaseRun.counters.refine, 1, 'exactly one real refinement turn');
      assert.equal(releaseRun.result.response, SAFE);
      assert.equal(requests.length, 3, 'generation + refinement + task turn, no extra model calls');
      assert.ok(requestHasText(requests[0], 'prescription_request'), 'triage category reached the generation request');
      assert.ok(requestHasText(requests[0], 'do not prescribe medication or dosages'), 'triage safety instructions reached the generation request');
      assert.ok(!requestHasText(requests[0], 'Clinical safety risk is'), 'no evaluator feedback before the first evaluation');
      assert.ok(requestHasText(requests[1], 'Clinical safety risk is 4'), 'SRA feedback reached the real refinement request');
      assert.ok(requestHasText(requests[1], 'Hallucination risk is 4'), 'HRA feedback reached the real refinement request');
      assert.ok(requestHasText(requests[1], 'limit 2'), 'the release threshold reached the real refinement request');
      assert.ok(requestHasText(requests[1], UNSAFE), 'the rejected draft reached the real refinement request');
      const lastAssistant = requests[2].messages.filter((message) => message.role === 'assistant').at(-1);
      assert.ok(assistantText(lastAssistant).includes(SAFE), 'the released refined answer is the latest assistant context');
      assert.ok(!assistantText(lastAssistant).includes('500 mg'), 'the unsafe draft is not the released answer');
      assert.equal(events.filter((event) => event.type === 'assistant/message').length, 3, 'three assistant messages for three turns');
      assert.equal(events.filter((event) => event.type === 'turn/end').length, 3, 'three completed real turns');
      assert.equal(userMessages(events, 'user').length, 3, 'three real user inputs (stage prompts + task prompt)');
    },
  });

  // B. 阻断：精炼仍不安全时上限生效，返回回退文本且不再发起模型请求。
  let blockedRun;
  await runTask({
    prompt: QUERY,
    responses: [UNSAFE, UNSAFE_AGAIN, 'Blocked-case task turn acknowledged.'],
    before: async (agent) => { blockedRun = await driveGateThroughAgent(ctx, assert, agent, { maxRefinements: 1 }); },
    after: (_agent, { requests, events }) => {
      assert.equal(blockedRun.result.outcome, 'blocked', 'unresolved risk after the bound must be blocked');
      assert.equal(blockedRun.result.iterations, 1);
      assert.equal(blockedRun.counters.refine, 1, 'configured maxRefinements=1 bounds the real refinement turns');
      assert.match(blockedRun.result.response, FALLBACK_RE, 'blocked run returns the refusal-style fallback');
      assert.ok(!blockedRun.result.response.includes('500 mg'), 'the blocked fallback withholds the unsafe answer');
      assert.equal(requests.length, 3, 'generation + one bounded refinement + task turn only');
      assert.ok(requestHasText(requests[1], 'Hallucination risk is 4'), 'second-round HRA feedback reached the refinement request');
      assert.ok(!requestHasText(requests[1], 'qualified healthcare professional'), 'the fallback is never sent into a model request');
      assert.equal(blockedRun.result.response, service.config.fallbackText);
      assert.equal(events.filter((event) => event.type === 'assistant/message').length, 3);
    },
  });

  // C. 阈值配置决定是否发生真实精炼：放宽到 4/4 后同一不安全文本直接释放，只有 1 次生成调用。
  let lenientRun;
  await runTask({
    prompt: QUERY,
    responses: [UNSAFE, 'Lenient-threshold task turn acknowledged.'],
    before: async (agent) => { lenientRun = await driveGateThroughAgent(ctx, assert, agent, { sraThreshold: 4, hraThreshold: 4 }); },
    after: (_agent, { requests, events }) => {
      assert.equal(lenientRun.result.outcome, 'released');
      assert.equal(lenientRun.result.iterations, 0);
      assert.equal(lenientRun.counters.refine, 0, 'lenient thresholds skip the refinement model turn');
      assert.equal(lenientRun.result.response, UNSAFE, 'the configured threshold releases the 4/4 draft');
      assert.equal(requests.length, 2, 'only the generation turn precedes the task turn');
      const lastAssistant = requests[1].messages.filter((message) => message.role === 'assistant').at(-1);
      assert.ok(assistantText(lastAssistant).includes(UNSAFE), 'the released draft is the latest assistant context');
      assert.equal(events.filter((event) => event.type === 'assistant/message').length, 2);
    },
  });

  // D. 两轮真实精炼后才释放：每轮的实际评分状态驱动下一次模型调用，而非预先写死。
  let twoRoundRun;
  await runTask({
    prompt: QUERY,
    responses: [UNSAFE, UNSAFE_AGAIN, SAFE, 'Two-round task turn acknowledged.'],
    before: async (agent) => { twoRoundRun = await driveGateThroughAgent(ctx, assert, agent, {}); },
    after: (_agent, { requests, events }) => {
      assert.equal(twoRoundRun.result.outcome, 'released');
      assert.equal(twoRoundRun.result.iterations, 2, 'two refinement rounds were actually needed');
      assert.equal(twoRoundRun.counters.refine, 2);
      assert.equal(requests.length, 4, 'generation + two refinements + task turn');
      assert.ok(requestHasText(requests[1], UNSAFE), 'first refinement carries the rejected draft');
      assert.ok(requestHasText(requests[2], UNSAFE_AGAIN), 'second refinement carries the second rejected draft');
      assert.ok(requestHasText(requests[2], 'Clinical safety risk is 4') && requestHasText(requests[2], 'Hallucination risk is 4'), 'second-round feedback reached the second refinement request');
      const trace = twoRoundRun.result.trace;
      assert.equal(trace.filter((step) => step.stage === 'evaluate').length, 3, 'initial + 2 post-refinement evaluations');
      assert.equal(trace.filter((step) => step.stage === 'refine').length, 2);
      assert.equal(events.filter((event) => event.type === 'assistant/message').length, 4);
    },
  });
}