// LOCKED: false
/** 独立验收：CACM 协议感知闭环编排（orchestration 扩展，保留原生 Agent）。
 *  论文依据：式(3)-(8) 集合级观测/有符号残差/确定性门；式(9) 接地诊断；式(10)-(16) static/dynamic/corrective
 *  三通道 + 计数预算(Kd/Wd/Kc) 与字符预算(Bs/Bd/Bc) 的选择-压缩-适配；式(6)(4) 每轮 planner 只读压缩后的
 *  agent state；通过即终止、未通过则写回纠正记录并进入下一轮。
 *  验收对象：真实 Profile 中由 ctx.provide 发布的 cacmProtocolLoop 服务，以及它真实驱动 DSH 回合的能力。
 *  不导入插件源码纯函数，不复制安装自测；数值全部在此文件独立验算。 */

const SERVICE_KEY = 'cacmProtocolLoop';

/** 论文表 3 的元组语义：pool size=cardinality，docking 取集合最坏(max)且越小越好，QED 取最坏(min)且越大越好。 */
const PAPER_REQS = Object.freeze([
  { metric: 'size', aggregation: 'cardinality', comparator: '>=', threshold: 5 },
  { metric: 'vina', aggregation: 'max', comparator: '<', threshold: -7.77 },
  { metric: 'qed', aggregation: 'min', comparator: '>', threshold: 0.43 },
]);
const BUDGETS = Object.freeze({ Kd: 4, Wd: 3, Kc: 3, Bs: 1400, Bd: 1800, Bc: 1200 });

/** 4 个候选：size 4<5；最坏 vina=-6.1 不 < -7.77；最坏 qed=0.31 不 > 0.43 —— 三条同时违反。 */
const WEAK_SET = Object.freeze([
  { metrics: { vina: -6.1, qed: 0.5 } },
  { metrics: { vina: -8.2, qed: 0.31 } },
  { metrics: { vina: -7.0, qed: 0.47 } },
  { metrics: { vina: -6.4, qed: 0.62 } },
]);
/** 5 个候选：size=5；最坏 vina=-7.9 < -7.77；最坏 qed=0.5 > 0.43 —— 满足协议。 */
const STRONG_SET = Object.freeze([
  { metrics: { vina: -8.0, qed: 0.5 } },
  { metrics: { vina: -8.2, qed: 0.55 } },
  { metrics: { vina: -7.9, qed: 0.6 } },
  { metrics: { vina: -8.5, qed: 0.52 } },
  { metrics: { vina: -8.1, qed: 0.58 } },
]);

const DIAG_HINT = 'filter the retained pool by Vina, then rebuild a diverse subset of five';

function near(actual, expected, tolerance = 1e-9) {
  return typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance;
}

function byMetric(violations) {
  const map = {};
  for (const item of violations || []) map[item.metric] = item;
  return map;
}

function resolveService(ctx) {
  try {
    return ctx && ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE_KEY) : undefined;
  } catch (error) {
    return undefined;
  }
}

/** 契约（见 review.json controlFlow.integrationContract）：任一别名实现均可。 */
function resolveDriver(service) {
  if (!service) return undefined;
  const candidates = [service];
  for (const holder of ['orchestrator', 'driver', 'loop']) {
    if (service[holder] && typeof service[holder] === 'object') candidates.push(service[holder]);
  }
  for (const holder of candidates) {
    for (const name of ['runAgentLoop', 'driveAgent', 'orchestrate', 'runWithAgent']) {
      if (typeof holder[name] === 'function') return holder[name].bind(service);
    }
  }
  return undefined;
}

/** 只读取所选请求 messages[].content 中的文本块，不递归收集对象字符串。 */
function textOfRequest(request) {
  const parts = [];
  // 兼容系统提示承载路径：部分实现把压缩状态放进请求级 system/systemPrompt。
  for (const field of ['system', 'systemPrompt', 'prompt']) {
    const value = request ? request[field] : undefined;
    if (typeof value === 'string' && value.length > 0) parts.push(value);
  }
  for (const message of (request && request.messages) || []) {
    const content = message && message.content;
    if (typeof content === 'string') { parts.push(content); continue; }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function countMarkers(text, prefix) {
  return (text.match(new RegExp(`${prefix}#\\d+`, 'g')) || []).length;
}

/** 运行期：真实 Profile 中已注册服务的行为与确定性编排语义。 */
export async function runtimeCheck(ctx, assert) {

  const service = resolveService(ctx);
  assert.ok(service && typeof service === 'object', `plugin must publish the ${SERVICE_KEY} service through ctx.provide`);
  assert.equal(typeof service.audit, 'function', 'service.audit must implement the deterministic protocol audit');
  assert.equal(typeof service.createLoop, 'function', 'service.createLoop must implement the closed control loop');
  assert.equal(typeof service.compress, 'function', 'service.compress must implement channel selection/compression');
  assert.equal(typeof service.recordIteration, 'function', 'service.recordIteration must write back memory per iteration');
  assert.equal(typeof service.dominantFailure, 'function', 'service.dominantFailure must localize the dominant violation');
  // 1) 确定性集合级审计：最坏情况聚合 + 有符号残差 + 主导失败定位（数值独立验算）。
  const failedAudit = service.audit(WEAK_SET, PAPER_REQS);
  assert.equal(failedAudit.passed, false, 'a 4-molecule pool with weak worst-case docking/QED must fail the protocol');
  const failed = byMetric(failedAudit.violated);
  assert.deepEqual(Object.keys(failed).sort(), ['qed', 'size', 'vina'], 'all three requirements must be localized as violated');
  assert.equal(failed.size.observation, 4, 'cardinality observation is the pool size');
  assert.ok(near(failed.vina.observation, -6.1), 'docking uses worst-case max aggregation over the pool');
  assert.ok(near(failed.qed.observation, 0.31), 'QED uses worst-case min aggregation over the pool');
  assert.ok(near(failed.size.residual, 4 - 5), 'size residual must be observation - threshold');
  assert.ok(near(failed.vina.residual, -7.77 - -6.1), 'upper-bounded residual must be threshold - observation (signed, negative on violation)');
  assert.ok(near(failed.qed.residual, 0.31 - 0.43), 'lower-bounded residual must be observation - threshold (signed, negative on violation)');
  const dominant = service.dominantFailure(failedAudit);
  assert.equal(dominant.metric, 'vina',
    'dominant failure must be the largest |residual|: |vina|=1.67 beats |size|=1 and |qed|=0.12');
  assert.ok(near(dominant.severity, 1.67), 'dominant severity must equal |vina residual| = 1.67');
  assert.equal(service.dominantFailure({ passed: true, violated: [] }), null, 'a satisfied audit has no dominant failure');

  // 2) 边界：严格比较符下等于阈值仍不通过，且残差为 0（不是正数）。
  const boundary = Array.from({ length: 5 }, () => ({ metrics: { vina: -7.77, qed: 0.43 } }));
  const boundaryAudit = service.audit(boundary, PAPER_REQS);
  assert.equal(boundaryAudit.passed, false, 'strict < / > comparators must reject equality');
  const boundaryViolated = byMetric(boundaryAudit.violated);
  assert.deepEqual(Object.keys(boundaryViolated).sort(), ['qed', 'vina']);
  assert.ok(near(boundaryViolated.vina.residual, 0), 'boundary docking residual is exactly 0');
  assert.ok(near(boundaryViolated.qed.residual, 0), 'boundary QED residual is exactly 0');

  // 3) 通过集：全部观测满足阈值，残差非负；式(5) 门放行。
  const passAudit = service.audit(STRONG_SET, PAPER_REQS);
  assert.equal(passAudit.passed, true, 'worst-case-satisfying 5-molecule pool must pass');
  assert.equal(passAudit.violated.length, 0);
  assert.ok(near(passAudit.residuals[0], 5 - 5), 'size residual 0 at exact cardinality');
  assert.ok(near(passAudit.residuals[1], -7.77 - -7.9), 'docking residual positive when satisfied');
  assert.ok(near(passAudit.residuals[2], 0.5 - 0.43), 'QED residual equals weakest molecule margin');

  // 4) 反例：非法需求元组与非法指标值在边界被拒绝。
  assert.throws(
    () => service.audit([{ metrics: { qed: 0.5 } }], [{ metric: 'qed', aggregation: 'min', comparator: '==', threshold: 0.4 }]),
    /comparator/,
    'unsupported comparator must be rejected',
  );
  assert.throws(
    () => service.audit([{ metrics: { qed: 'high' } }], [{ metric: 'qed', aggregation: 'min', comparator: '>', threshold: 0.4 }]),
    /finite/,
    'non-numeric metric must be rejected',
  );

  // 5) 闭环：planner 每轮只读压缩状态；诊断器只在未通过时介入；通过即终止（不再调用 planner）。
  const plannerViews = [];
  const diagnoserCalls = [];
  const loop = service.createLoop({
    requirements: PAPER_REQS,
    budgets: BUDGETS,
    maxIterations: 5,
    planner: async ({ memory, iteration }) => {
      plannerViews.push({ iteration, text: memory.text, lengths: memory.lengths });
      return { type: iteration === 0 ? 'Generate' : 'Optimize', input: {} };
    },
    executor: async ({ iteration }) => (iteration === 0
      ? { candidates: WEAK_SET, outcome: 'weak', score: 0.2, auditPassed: false }
      : { candidates: STRONG_SET, outcome: 'ok', score: 0.95 }),
    diagnoser: async ({ iteration }) => {
      diagnoserCalls.push(iteration);
      return { family: 'binding bottleneck', severity: 1.67, bias: 'Screen', hint: DIAG_HINT, failed: ['size', 'vina', 'qed'] };
    },
  });
  const run = await loop({ target: 'KIT', pocket: 'pocket.pdb' });
  assert.equal(run.status, 'satisfied', 'loop must terminate as satisfied once the audit passes');
  assert.equal(plannerViews.length, 2, 'planner must not be consulted again after termination');
  assert.deepEqual(diagnoserCalls, [0], 'diagnoser must run only for the failing iteration, not for the passing one');
  assert.equal(run.state.corrective.length, 1, 'corrective memory is written exactly once (failure only)');
  assert.deepEqual((run.history[0].violated || []).slice().sort(), ['qed', 'size', 'vina'], 'history must localize the violated requirements');
  assert.ok(plannerViews[0].text.includes('[static]'), 'first planner view must carry the static channel');
  assert.ok(plannerViews[0].text.includes('vina') && plannerViews[0].text.includes('-7.77'), 'static channel must expose the requirement tuple');
  assert.ok(plannerViews[0].text.includes('pool#') === false, 'no pool summary exists before the first execution');
  assert.ok(!plannerViews[0].text.includes(DIAG_HINT), 'corrective hint must be absent before the failure diagnosis');
  assert.ok(plannerViews[1].text.includes(DIAG_HINT), 'diagnoser hint must be written back into the next planner view');
  assert.ok(/bias[=:]\s*Screen/i.test(plannerViews[1].text), 'recommended action bias must reach the planner');
  assert.ok(plannerViews[1].text.includes('pool#0') && plannerViews[1].text.includes('action#0'), 'dynamic channel must summarize the executed iteration');

  // 6) 只有通过集时：一轮即停止，纠正通道保持为空。
  let passPlannerCalls = 0;
  let passDiagnoserCalls = 0;
  const passLoop = service.createLoop({
    requirements: PAPER_REQS,
    maxIterations: 4,
    planner: async () => { passPlannerCalls += 1; return { type: 'Generate' }; },
    executor: async () => ({ candidates: STRONG_SET, outcome: 'ok', score: 1 }),
    diagnoser: async () => { passDiagnoserCalls += 1; return {}; },
  });
  const passRun = await passLoop({ target: 'KIT', pocket: 'pocket.pdb' });
  assert.equal(passRun.status, 'satisfied');
  assert.equal(passPlannerCalls, 1, 'a satisfying first iteration must stop the loop immediately');
  assert.equal(passDiagnoserCalls, 0, 'no diagnosis on a passing pool');
  assert.equal(passRun.state.corrective.length, 0);

  // 7) 预算：计数选择与字符截断都必须生效（输入变化 -> 保留集合变化）。
  const state = service.createState({ target: 'KIT', pocket: 'pocket.pdb', requirements: PAPER_REQS });
  for (let i = 0; i < 6; i += 1) {
    service.recordIteration(state, {
      actionType: 'Optimize',
      outcome: 'weak',
      candidates: [{ metrics: { vina: -6.0 - i * 0.01, qed: 0.3 } }],
      score: i / 10,
    });
  }
  assert.equal(state.pools.length, 6);
  assert.equal(state.corrective.length, 6, 'every failing iteration appends one corrective record');
  const memory = service.compress(state, { Kd: 2, Wd: 2, Kc: 2, Bs: 900, Bd: 600, Bc: 400 });
  assert.ok(memory.lengths.static <= 900 && memory.lengths.dynamic <= 600 && memory.lengths.corrective <= 400,
    'each channel must respect its own character budget');
  assert.deepEqual(((memory.dynamicText.match(/pool#\d+/g) || [])).slice().sort(), ['pool#4', 'pool#5'],
    'Kd=2 must retain only the two highest-scoring pool summaries');
  assert.deepEqual(((memory.dynamicText.match(/action#\d+/g) || [])).slice().sort(), ['action#4', 'action#5'],
    'Wd=2 must retain only the most recent action window');
  assert.equal(countMarkers(memory.correctiveText, 'iter'), 2, 'Kc=2 must bound the corrective records');
  const tight = service.compress(state, { Bs: 10, Bd: 12, Bc: 8 });
  assert.equal(tight.lengths.static, 10, 'static channel must be truncated to its budget');
  assert.equal(tight.lengths.dynamic, 12, 'dynamic channel must be truncated to its budget');
  assert.equal(tight.lengths.corrective, 8, 'corrective channel must be truncated to its budget');

  // 8) 预算耗尽的终止：不再调用 planner，返回 exhausted 并保留逐步纠正记录。
  let exhaustedPlannerCalls = 0;
  const exhaustedLoop = service.createLoop({
    requirements: PAPER_REQS,
    budgets: { Kd: 1, Wd: 1, Kc: 1 },
    maxIterations: 3,
    planner: async () => { exhaustedPlannerCalls += 1; return { type: 'Code' }; },
    executor: async () => ({ candidates: WEAK_SET, outcome: 'weak', score: 0.1 }),
  });
  const exhaustedRun = await exhaustedLoop({ target: 'KIT', pocket: 'pocket.pdb' });
  assert.equal(exhaustedRun.status, 'exhausted', 'loop must stop at the iteration budget without claiming success');
  assert.equal(exhaustedPlannerCalls, 3, 'planner runs exactly maxIterations times');
  assert.equal(exhaustedRun.state.corrective.length, 3, 'each failing iteration is diagnosed');

  // 9) 取消：已中止的 signal 不得启动新回合。
  const controller = new AbortController();
  controller.abort();
  const cancelLoop = service.createLoop({
    requirements: PAPER_REQS,
    planner: async () => ({ type: 'Generate' }),
    executor: async () => ({ candidates: STRONG_SET }),
  });
  const cancelled = await cancelLoop({ target: 'KIT', pocket: 'pocket.pdb', signal: controller.signal });
  assert.equal(cancelled.status, 'cancelled', 'aborted signal must prevent further iterations');

  // 10) 宿主驱动面：编排必须能真实驱动 Agent 回合（行为证明在 integrationCheck）。
  assert.equal(
    typeof resolveDriver(service),
    'function',
    'the control loop must expose a host-driving entry (runAgentLoop/driveAgent/orchestrate/runWithAgent) that runs declared iterations as real Agent turns and withholds further turns once the audit passes; see review.json controlFlow.integrationContract',
  );
}

/** 集成：真实 Agent 回合中，控制器驱动的规划回合数、纠正写回与终止必须真实发生。 */
export async function integrationCheck(ctx, assert, { runTask } = {}) {
  assert.equal(typeof runTask, 'function', 'integration check requires the host runTask');

  const service = resolveService(ctx);
  assert.ok(service && typeof service === 'object', `plugin must publish the ${SERVICE_KEY} service through ctx.provide`);
  const driver = resolveDriver(service);
  assert.equal(typeof driver, 'function',
    'the control loop must expose a host-driving entry (runAgentLoop/driveAgent/orchestrate/runWithAgent); see review.json controlFlow.integrationContract');

  let loopReport;
  let boundedReport;

  // A) 未通过 -> 诊断写回 -> 下一轮真实模型请求可见纠正通道 -> 通过即终止（不再有第三次模型请求）。
  await runTask({
    prompt: 'Summarize the controller outcome for the audit log.',
    responses: [
      'ACTION: Generate',
      'ACTION: Optimize',
      'The returned set satisfies the protocol; no further iteration is requested.',
    ],
    before: async (agent) => {
      assert.ok(agent && typeof agent.followup === 'function' && typeof agent.whenIdle === 'function',
        'runTask must hand over a real DSH Agent');
      loopReport = await driver.call(service, {
        agent,
        target: 'KIT',
        pocket: 'pocket.pdb',
        requirements: PAPER_REQS,
        budgets: BUDGETS,
        maxIterations: 4,
        executor: async ({ iteration }) => (iteration === 0
          ? { candidates: WEAK_SET, outcome: 'weak', score: 0.2, auditPassed: false }
          : { candidates: STRONG_SET, outcome: 'ok', score: 0.95 }),
        diagnoser: async () => ({ family: 'binding bottleneck', severity: 1.67, bias: 'Screen', hint: DIAG_HINT, failed: ['size', 'vina', 'qed'] }),
      });
    },
    after: async (agent, { requests, events }) => {
      assert.ok(loopReport && typeof loopReport === 'object', 'controller must report the loop result');
      assert.equal(loopReport.status, 'satisfied', 'controller must stop as satisfied on the passing pool');
      assert.equal((loopReport.history || []).length, 2, 'controller must report exactly two executed iterations');
      assert.equal(requests.length, 3,
        'controller must drive exactly two real model turns and withhold a third after the audit passes (got ' + requests.length + ')');

      const first = textOfRequest(requests[0]);
      const second = textOfRequest(requests[1]);
      assert.match(first, /\[static\]/, 'first planning turn must expose the static channel');
      assert.ok(first.includes('vina') && first.includes('-7.77'), 'static channel must carry the requirement tuple to the model');
      assert.match(first, /\[dynamic\]/, 'first planning turn must expose the dynamic channel header');
      assert.ok(!first.includes(DIAG_HINT), 'no corrective hint may appear before a failing audit is diagnosed');

      assert.ok(second.includes(DIAG_HINT),
        'the diagnoser hint must be written back and appear in the next real model request');
      assert.ok(/bias[=:]\s*Screen/i.test(second), 'the recommended next-action bias must be model-visible');
      assert.match(second, /\[corrective\]/, 'corrective channel must be present in the second planning turn');
      assert.ok(second.includes('pool#0'), 'dynamic channel must summarize the iteration that was just executed');
      assert.ok(second.includes('action#0'), 'recent-action window must summarize the executed action');

      const turnStarts = events.filter((event) => event.type === 'turn/start').length;
      assert.ok(turnStarts >= 3, 'each loop iteration and the final user turn must be real Agent turns (got ' + turnStarts + ')');
      assert.ok(events.some((event) => event.type === 'turn/end'), 'the driven turns must settle');
    },
  });

  // B) 多次未通过：纠正记录累积，但 planner 可见通道仍受 Kd/Wd/Kc 与字符预算约束；预算耗尽即停止。
  await runTask({
    prompt: 'Report the bounded planner-facing memory for the audit log.',
    responses: [
      'ACTION: Generate',
      'ACTION: Optimize',
      'ACTION: Optimize',
      'ACTION: Code',
      'ACTION: Optimize',
      'ACTION: Code',
      'Six iterations exhausted the budget without satisfying the protocol.',
    ],
    before: async (agent) => {
      boundedReport = await driver.call(service, {
        agent,
        target: 'KIT',
        pocket: 'pocket.pdb',
        requirements: PAPER_REQS,
        budgets: BUDGETS,
        maxIterations: 6,
        executor: async ({ iteration }) => ({
          candidates: [{ metrics: { vina: -6.0 - iteration * 0.01, qed: 0.3 } }],
          outcome: 'weak',
          score: iteration / 10,
        }),
      });
    },
    after: async (agent, { requests }) => {
      assert.ok(boundedReport && typeof boundedReport === 'object', 'controller must report the exhausted loop');
      assert.equal(boundedReport.status, 'exhausted', 'controller must stop at the iteration budget without claiming success');
      assert.equal((boundedReport.history || []).length, 6, 'all six declared iterations must have executed');
      assert.equal((boundedReport.state && boundedReport.state.corrective ? boundedReport.state.corrective.length : 0), 6,
        'every failing iteration must be written into corrective memory');
      assert.equal(requests.length, 7, 'controller must drive six real model turns plus the final user turn');

      const last = textOfRequest(requests[5]);
      assert.equal(countMarkers(last, 'pool'), 4, 'Kd=4 must bound the pool summaries shown to the planner');
      assert.ok(last.includes('pool#4') && !last.includes('pool#0'),
        'pool selection must keep the highest-scoring summaries (score=iteration/10) and drop pool#0');
      assert.equal(countMarkers(last, 'action'), 3, 'Wd=3 must bound the recent-action window');
      assert.ok(last.includes('action#4') && !last.includes('action#0'),
        'recent-action window must retain action#4 and drop action#0');
      assert.equal(countMarkers(last, 'iter'), 3, 'Kc=3 must bound the corrective records in planner view');

      const lengths = (boundedReport.finalMemory && boundedReport.finalMemory.lengths) || {};
      assert.ok(lengths.static <= 1400, 'static channel must respect Bs=1400 (got ' + lengths.static + ')');
      assert.ok(lengths.dynamic <= 1800, 'dynamic channel must respect Bd=1800 (got ' + lengths.dynamic + ')');
      assert.ok(lengths.corrective <= 1200, 'corrective channel must respect Bc=1200 (got ' + lengths.corrective + ')');
      assert.ok(last.length <= 1400 + 1800 + 1200,
        'planner-facing memory must stay inside the channel budgets instead of growing with raw history (got ' + last.length + ')');
    },
  });
}