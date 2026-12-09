/**
 * 独立验收：MAGDA evaluationFeedback 扩展（Bani-Harouni et al., MAGDA, arXiv:2409.06351）。
 *
 * 论文依据（控制流程判断）：
 *  - Sec 2.2：每个 finding 用正/负描述分别与图像算余弦相似度，再做二类 softmax；
 *    只有阳性概率超过验证集校准阈值 psi=0.55 才记 Positive，否则 Negative（抑制 CLIP 过预测）。
 *  - Sec 4 / Table 4：naive negation（前置 "no"）与 Screening Agent 生成的 LLM 否定描述消融对比。
 *  - Sec 2.3/2.4：诊断 Agent 给出 CoT 推理与 yes/no；Refinement Agent 评价推理质量、
 *    考虑疾病间依赖，输出最终预测；全部阴性推出 "No Finding"（单标签 Longtail 变体另行处理）。
 *  - 能力说明：观察真实 session/event，汇总事件、工具调用重复与失败分类。
 *
 * 控制流程结论：本 Entry 声明为 evaluationFeedback 扩展服务，不决定下一次模型/工具调用，
 * 不替换 ReAct，也不做外层编排。因此：
 *  - runtimeCheck 直接对当前已安装插件注册的真实服务（ctx.reflect.get('magdaEval')）验证
 *    「输入变化 -> 判定/汇总变化」，并验证真实 session 事件被服务逐条观察；
 *  - integrationCheck 用一个真实 DSH Agent 回合（runTask 确定性响应）驱动真实 bash 工具，
 *    验证真实工具调用身份/失败结果/正文输出实际改变服务统计，且插件没有阻塞或改写该回合。
 *
 * 修正记录（相对旧检查 independent/972320b2）：
 *  - 旧检查 deltaLow = logit(psi) - 0.3 在 psi=0.55 时 sigmoid≈0.4752，小于 0.5，
 *    却要求 0.5 < p < psi 且 suppressedByThreshold=true —— 用例自相矛盾（旧 check 即在此失败）。
 *  - 本检查改为在 logit 空间取 psi 的内点：dSupp = logit(psi)/2 => p = sigmoid(dSupp) ∈ (0.5, psi)，
 *    阈值内外对照用独立推导的 sigmoid 计算选择（见 fixtures-preflight.mjs 与 review.json）。
 *  - 旧检查要求「缺少 description 的 bash 调用必须产生 isError」，本检查保留该反例，但依据真实
 *    工具/结果判定：缺 description 与空 description 两种真实非法调用，至少一个产生 isError 的
 *    tool/result 才算失败分类生效；同时保留非零退出码命令（isError=false，正文 [exit code: 3]）
 *    作为反例，只断言其真实执行，不把它伪造成 isError。
 *
 * 约束：不导入插件源码、不硬编码旧 entry hash、不枚举 reflect.store、不创建假 ctx、不请求外部模型。
 */
const SERVICE = 'magdaEval';
const PAPER_PSI = 0.55;

function logit(p) {
  return Math.log(p / (1 - p));
}

function sigmoid(x) {
  return 1 / (1 + Math.exp(-x));
}

function near(a, b, eps = 1e-9) {
  return typeof a === 'number' && Math.abs(a - b) <= eps;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getService(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get 必须可用');
  const svc = ctx.reflect.get(SERVICE);
  assert.ok(
    svc && typeof svc === 'object',
    `插件必须通过 ctx.provide 注册真实服务 ${SERVICE}（ctx.reflect.get 读取，不枚举 store）`,
  );
  return svc;
}

/** 只取模型可见消息正文：messages[].content 中的 text 块，不递归收集整个请求对象。 */
function messageTexts(request) {
  const texts = [];
  for (const message of (request && request.messages) || []) {
    const blocks = Array.isArray(message && message.content) ? message.content : [message && message.content];
    for (const block of blocks) {
      if (block && typeof block === 'object' && typeof block.text === 'string') texts.push(block.text);
    }
  }
  return texts;
}

/** 真实事件正文：user/message 的 data 即 UserMessage；tool/result 的 data.message 是 ToolResultMessage。 */
function eventContentText(event) {
  const data = event && event.data;
  if (!data || typeof data !== 'object') return '';
  const message = data.message && typeof data.message === 'object' ? data.message : data;
  const blocks = Array.isArray(message.content) ? message.content : [message.content];
  return blocks
    .filter((block) => block && typeof block === 'object' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function toolResultText(event) {
  const data = event && event.data;
  const message = data && data.message && typeof data.message === 'object' ? data.message : null;
  if (!message) return '';
  const blocks = Array.isArray(message.content) ? message.content : [message.content];
  return blocks
    .filter((block) => block && typeof block === 'object' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function toolResultIsError(event) {
  const data = event && event.data;
  const message = data && data.message;
  return !!(message && typeof message === 'object' && message.isError === true);
}

function sourceKind(event) {
  const source = (event && event.source) || (event && event.data && event.data.source);
  return source && typeof source.kind === 'string' ? source.kind : null;
}

function toolCallIdentity(event) {
  const data = (event && event.data) || {};
  const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments);
  return `${data.name}\u0000${args}`;
}

// ---------------------------------------------------------------------------
// runtimeCheck：当前 Profile 中已安装的真实插件服务
// ---------------------------------------------------------------------------
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback', '本 Entry 的 harness.role 必须是 evaluationFeedback');
  assert.equal(typeof entryId, 'string', 'entryId 必须由宿主提供');
  const svc = getService(ctx, assert);

  for (const method of ['recordEvent', 'recordFinding', 'recordPrediction', 'refine', 'summary']) {
    assert.equal(typeof svc[method], 'function', `magdaEval.${method} 必须是真实服务方法`);
  }

  // ---------- 机制 (1)：softmax + psi 阈值判定（论文 Sec 2.2，psi 默认 0.55） ----------
  const psi = svc.psi;
  assert.equal(typeof psi, 'number', 'magdaEval 必须暴露校准阈值 psi');
  assert.ok(near(psi, PAPER_PSI, 1e-12), `默认阈值必须是论文校验集校准的 psi=${PAPER_PSI}，实际 ${psi}`);

  const posDesc = 'increased width of the heart shadow';
  const negDesc = 'normal width of the heart shadow';
  const dIn = logit(psi) + 0.5;        // sigmoid ≈ 0.6664 > psi
  const dNear = logit(psi) + 0.02;     // sigmoid ≈ 0.5550，刚过阈值
  const dSupp = logit(psi) / 2;        // sigmoid ≈ 0.5251，位于 (0.5, psi)：真正的“被抑制的过预测”
  const dOut = logit(psi) - 2;         // sigmoid ≈ 0.0940 < 0.5：明显阴性

  const s0 = svc.summary();
  const rIn = svc.recordFinding({ positiveDescription: posDesc, negativeDescription: negDesc, posSim: dIn, negSim: 0 });
  const rNear = svc.recordFinding({ positiveDescription: posDesc, negativeDescription: negDesc, posSim: dNear, negSim: 0 });
  const rSupp = svc.recordFinding({ positiveDescription: posDesc, negativeDescription: negDesc, posSim: dSupp, negSim: 0 });
  const rOut = svc.recordFinding({ positiveDescription: posDesc, negativeDescription: negDesc, posSim: dOut, negSim: 0 });

  assert.equal(rIn.label, 'Positive', `阳性概率 ${rIn.positiveProbability} > psi=${psi} 必须判 Positive`);
  assert.ok(rIn.positiveProbability > psi);
  assert.ok(near(rIn.positiveProbability, sigmoid(dIn)), '阳性概率必须等于两个相似度的 softmax（独立 sigmoid 验算）');
  assert.ok(near(rIn.positiveProbability + rIn.negativeProbability, 1), 'softmax 必须归一');
  assert.equal(rIn.suppressedByThreshold, false, '超过阈值的阳性不是被抑制的过预测');

  assert.equal(rNear.label, 'Positive', '刚过阈值的 finding 必须判 Positive（阈值是严格上界对照）');
  assert.ok(rNear.positiveProbability > psi && rNear.positiveProbability < rIn.positiveProbability);

  assert.equal(rSupp.label, 'Negative', `0.5 < p < psi 的过预测必须被阈值抑制（实际 p=${rSupp.positiveProbability}）`);
  assert.ok(rSupp.positiveProbability > 0.5 && rSupp.positiveProbability < psi);
  assert.equal(rSupp.suppressedByThreshold, true, '被 psi 抑制的 CLIP 过预测必须单独记录');
  assert.ok(near(rSupp.positiveProbability, sigmoid(dSupp)), '抑制用例的概率必须与独立 sigmoid 计算一致');

  assert.equal(rOut.label, 'Negative');
  assert.ok(rOut.positiveProbability < 0.5);
  assert.equal(rOut.suppressedByThreshold, false, '明显阴性不是“被抑制的过预测”');

  assert.ok(
    rIn.positiveProbability > rNear.positiveProbability
      && rNear.positiveProbability > rSupp.positiveProbability
      && rSupp.positiveProbability > rOut.positiveProbability,
    '相似度差增大必须单调提高阳性概率（输入变化 -> 输出变化）',
  );

  // 阈值是真实参数：提高 psi 必须改变同一相似度输入的判定。
  const rStrict = svc.recordFinding({ positiveDescription: posDesc, negativeDescription: negDesc, posSim: dIn, negSim: 0, psi: 0.9 });
  assert.equal(rStrict.label, 'Negative', 'psi=0.9 时同一 p≈0.666 必须被判 Negative（psi 不是硬编码）');
  assert.equal(rStrict.suppressedByThreshold, true);
  assert.throws(
    () => svc.recordFinding({ positiveDescription: posDesc, negativeDescription: negDesc, posSim: dIn, negSim: 0, psi: 2 }),
    (error) => error instanceof RangeError,
    'psi 越界必须被拒绝',
  );

  const s1 = svc.summary();
  assert.equal(s1.findings - s0.findings, 5, 'summary 必须按真实 recordFinding 次数累计');
  assert.equal(s1.positiveFindings - s0.positiveFindings, 2, '阳性发现计数必须与 psi 判定一致');
  assert.equal(s1.suppressedByThreshold - s0.suppressedByThreshold, 2, '抑制计数必须与判定一致');

  // ---------- 机制 (2)：naive vs LLM 否定描述质量（论文 Table 4 消融） ----------
  assert.equal(typeof svc.compareNegationStrategies, 'function', '服务必须暴露 compareNegationStrategies，机制不能只留在自测纯函数里');
  assert.equal(typeof svc.scoreNegation, 'function', '服务必须暴露 scoreNegation 供反馈读取');
  const naiveNeg = 'no increased width of the heart shadow';
  const llmNeg = 'the heart shadow has normal width';
  const cmp = svc.compareNegationStrategies([{ positiveDescription: posDesc, naiveNegative: naiveNeg, llmNegative: llmNeg }]);
  assert.equal(cmp.count, 1);
  assert.ok(cmp.llmMeanScore > cmp.naiveMeanScore, `LLM 否定描述必须优于 naive no-前缀（${cmp.llmMeanScore} vs ${cmp.naiveMeanScore}）`);
  assert.equal(cmp.llmBetter, true);

  const dupCmp = svc.compareNegationStrategies([{ positiveDescription: posDesc, naiveNegative: naiveNeg, llmNegative: posDesc }]);
  assert.equal(dupCmp.count, 1);
  assert.equal(dupCmp.llmBetter, false, '把阳性描述原文当作“否定描述”必须比 naive 更差（对照方向）');
  assert.equal(dupCmp.llmMeanScore, 0, '与阳性描述相同的否定描述必须被判为无效');
  assert.throws(
    () => svc.scoreNegation(posDesc, ''),
    (error) => error instanceof TypeError,
    '空否定描述必须被拒绝',
  );

  // ---------- 机制 (3)：推理质量 + 疾病依赖的自精炼（论文 Sec 2.3/2.4） ----------
  const goodReasoning = 'Finding #3 shows increased width of the heart shadow. Therefore, my answer is: yes.';
  const findings = [{ label: 'Positive', positiveDescription: posDesc }];
  const ref1 = svc.refine({
    predictions: [
      { disease: 'Cardiomegaly', prediction: 'yes', reasoning: goodReasoning, findings },
      { disease: 'Pneumonia', prediction: 'yes', reasoning: 'short', findings: [] },
    ],
    dependencies: [],
  });
  assert.equal(ref1.final.find((f) => f.disease === 'Cardiomegaly').prediction, 'yes', '含结论句、引用 finding 编号且长度足够的推理必须保留阳性');
  assert.equal(ref1.final.find((f) => f.disease === 'Pneumonia').prediction, 'no', '推理质量不足的阳性必须被降级');
  assert.equal(ref1.noFinding, false, '仍有阳性时不能输出 No Finding');
  assert.ok(ref1.evaluations.find((e) => e.disease === 'Cardiomegaly').score > ref1.evaluations.find((e) => e.disease === 'Pneumonia').score);

  const ref2 = svc.refine({
    predictions: [
      { disease: 'Cardiomegaly', prediction: 'yes', reasoning: goodReasoning, findings },
      { disease: 'Enlarged Cardiomediastinum', prediction: 'yes', reasoning: goodReasoning, findings },
    ],
    dependencies: [{ from: 'Cardiomegaly', to: 'Enlarged Cardiomediastinum' }],
  });
  assert.equal(
    ref2.final.find((f) => f.disease === 'Enlarged Cardiomediastinum').prediction,
    'yes',
    '依赖源为阳性时必须保留被依赖疾病的阳性（依赖机制的正向对照）',
  );

  const ref3 = svc.refine({
    predictions: [
      { disease: 'Cardiomegaly', prediction: 'no', reasoning: 'Finding #1 shows a normal heart size. Therefore, my answer is: no.', findings: [] },
      { disease: 'Enlarged Cardiomediastinum', prediction: 'yes', reasoning: goodReasoning, findings },
    ],
    dependencies: [{ from: 'Cardiomegaly', to: 'Enlarged Cardiomediastinum' }],
  });
  assert.equal(
    ref3.final.find((f) => f.disease === 'Enlarged Cardiomediastinum').prediction,
    'no',
    '依赖源为阴性时必须把被依赖阳性降级（依赖输入变化 -> 输出变化）',
  );
  assert.equal(ref3.noFinding, true, '全部阴性时必须输出 No Finding');

  const s2 = svc.summary();
  assert.equal(s2.refinements - s1.refinements, 3, 'summary 必须累计真实 refine 调用次数');

  // ---------- 机制 (4)：真实会话事件观察 + 重复/失败统计 ----------
  const s3 = svc.summary();
  for (const key of ['events', 'repeatedToolCalls', 'totalToolCalls', 'failures', 'findings', 'positiveFindings', 'suppressedByThreshold', 'predictions', 'refinements']) {
    assert.equal(typeof s3[key], 'number', `summary.${key} 必须是数值`);
  }

  const okCall = { turn: 0, step: 0, callId: 'call-1', name: 'bash', arguments: '{"command":"echo magda-x"}' };
  svc.recordEvent({ type: 'tool/call', data: okCall });
  svc.recordEvent({ type: 'tool/call', data: { ...okCall, step: 1, callId: 'call-2' } });
  svc.recordEvent({ type: 'tool/call', data: { turn: 0, step: 2, callId: 'call-3', name: 'bash', arguments: '{"command":"echo magda-y"}' } });
  svc.recordEvent({
    type: 'tool/result',
    data: {
      turn: 0,
      step: 0,
      message: {
        id: 'msg-1',
        role: 'tool',
        content: [{ type: 'text', text: 'invalid description: expected a non-empty string' }],
        source: { kind: 'tool', callId: 'call-1' },
        toolCallId: 'call-1',
        isError: true,
      },
      error: { name: 'ToolArgsError', code: 'invalid-args', reason: 'invalid description' },
    },
  });
  svc.recordEvent({
    type: 'tool/result',
    data: {
      turn: 0,
      step: 1,
      message: {
        id: 'msg-2',
        role: 'tool',
        content: [{ type: 'text', text: 'magda-x' }],
        source: { kind: 'tool', callId: 'call-2' },
        toolCallId: 'call-2',
        isError: false,
      },
    },
  });
  const s4 = svc.summary();
  assert.equal(s4.events - s3.events, 5, '每个真实事件必须被计数一次');
  assert.equal(s4.totalToolCalls - s3.totalToolCalls, 3, '必须按 tool/call 事件累计工具调用总数');
  assert.equal(
    s4.repeatedToolCalls - s3.repeatedToolCalls,
    1,
    '两个相同 name+arguments 调用必须计为 1 次重复，不同参数不计重复',
  );
  assert.equal(s4.failures - s3.failures, 1, '只有 isError 的 tool/result 计入失败，正常结果不计');
  assert.equal(s4.failuresByCategory['invalid-args'], 1, '失败必须按真实 error.code 分类');

  // 真实 session：服务通过 ctx.on('session/event') 订阅，必须逐条观察真实 append。
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create 必须可用');
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', '真实 session 必须支持 append');
  await delay(150);
  const t0 = svc.summary().events;
  session.append('turn/start', { turn: 0 });
  await delay(100);
  const t1 = svc.summary().events;
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  await delay(100);
  const t2 = svc.summary().events;
  assert.equal(t1 - t0, 1, `真实 session 的 1 次 append 必须被观察 1 次，实际 ${t1 - t0}`);
  assert.equal(t2 - t1, 2, `真实 session 的 2 次 append 必须被观察 2 次，实际 ${t2 - t1}`);
}

// ---------------------------------------------------------------------------
// integrationCheck：另一个全新真实 DSH Profile 中的完整 Agent 回合
// ---------------------------------------------------------------------------
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback');
  assert.equal(typeof entryId, 'string');
  assert.equal(typeof runTask, 'function', 'runTask 必须由宿主提供');
  const svc = getService(ctx, assert);

  const psi = svc.psi;
  assert.ok(near(psi, PAPER_PSI, 1e-12), `默认阈值必须是论文 psi=${PAPER_PSI}，实际 ${psi}`);

  const PROMPT =
    '任务代号 MAGDA-PROBE-TURN-7X：请依次用 bash 执行两次完全相同的 echo 探测、一次不同的 echo 探测、'
    + '一次以非零退出码结束的命令，再提交一次缺少 description 与一次 description 为空的 bash 调用，最后原样汇报。';
  const probeOne = { description: 'magda probe one', command: 'echo magda-probe-1' };
  const probeTwo = { description: 'magda probe two', command: 'echo magda-probe-2' };
  const probeExit = { description: 'magda probe failing exit', command: 'exit 3' };
  const missingDescription = { command: 'echo magda-missing-description' };
  const emptyDescription = { description: '', command: 'echo magda-empty-description' };

  let baseline = null;
  let suppressedLabel = '';

  const result = await runTask({
    prompt: PROMPT,
    responses: [
      { tool: 'bash', arguments: probeOne },
      { tool: 'bash', arguments: probeOne },
      { tool: 'bash', arguments: probeTwo },
      { tool: 'bash', arguments: probeExit },
      { tool: 'bash', arguments: missingDescription },
      { tool: 'bash', arguments: emptyDescription },
      '探测执行完毕：两次 magda-probe-1、一次 magda-probe-2、一次 exit 3，以及两次参数非法的 bash 调用。',
    ],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before 必须收到真实 Agent');
      assert.ok(agent.session && typeof agent.session.append === 'function', 'agent 必须是完整 SDK Agent（含真实 session）');

      // 定向核对本任务所用真实 bash 工具的参数结构（当前原生契约：description 与 command 均必填）。
      let definitions = null;
      try {
        definitions = ctx.tools.definitions(agent);
      } catch {
        definitions = null;
      }
      if (!Array.isArray(definitions)) definitions = ctx.tools.definitions();
      assert.ok(Array.isArray(definitions), 'ctx.tools.definitions(agent) 必须返回真实工具定义数组');
      const bashDef = definitions.find((def) => def && def.name === 'bash');
      assert.ok(bashDef, '当前 Profile 必须注册真实 bash 工具');
      const parameters = bashDef.parameters && typeof bashDef.parameters === 'object' ? bashDef.parameters : {};
      const properties = parameters.properties && typeof parameters.properties === 'object' ? parameters.properties : {};
      const required = Array.isArray(parameters.required) ? parameters.required : [];
      assert.ok(properties.command, 'bash.parameters.properties.command 必须存在');
      assert.ok(properties.description, 'bash.parameters.properties.description 必须存在');
      assert.ok(required.includes('command'), `bash 必须要求 command，实际必填 ${required.join(',')}`);
      assert.ok(required.includes('description'), `bash 必须要求 description，实际必填 ${required.join(',')}`);

      // 真实服务调用：回合前写入一个 0.5<p<psi 的过预测，回合后核对其判定未变。
      const dSupp = logit(psi) / 2;
      const finding = svc.recordFinding({
        positiveDescription: 'increased width of the heart shadow',
        negativeDescription: 'normal width of the heart shadow',
        posSim: dSupp,
        negSim: 0,
      });
      suppressedLabel = finding.label;
      assert.equal(finding.label, 'Negative', `0.5<p<psi 的过预测必须判 Negative（p=${finding.positiveProbability}）`);
      assert.equal(finding.suppressedByThreshold, true);
      baseline = svc.summary();
      assert.equal(typeof baseline.events, 'number');
      assert.equal(typeof baseline.totalToolCalls, 'number');
    },
    after(agent, { requests, events }) {
      assert.ok(agent && typeof agent === 'object');
      assert.ok(Array.isArray(requests) && requests.length >= 3, `真实回合必须产生多次模型请求，实际 ${requests.length}`);
      assert.ok(Array.isArray(events) && events.length > 0, '真实回合必须产生会话事件');
      assert.ok(baseline, 'before 阶段必须已建立基线');

      // 真实用户输入：区分 source.kind，保留宿主注入的 runtime-context。
      const userMessages = events.filter((event) => event.type === 'user/message');
      assert.ok(userMessages.length >= 1, '真实回合必须包含 user/message');
      const directUser = userMessages.filter((event) => sourceKind(event) !== 'runtime-context');
      assert.ok(directUser.length >= 1, '必须能区分真实用户输入与宿主 runtime-context 注入');
      assert.ok(
        directUser.some((event) => eventContentText(event).includes('MAGDA-PROBE-TURN-7X')),
        '真实用户提问必须进入会话事件',
      );

      // 真实工具调用：确定性响应声明了 6 次 bash 调用，身份按 name+arguments 计算。
      const toolCalls = events.filter((event) => event.type === 'tool/call');
      assert.equal(toolCalls.length, 6, `确定性响应声明了 6 次 bash 调用，实际记录 ${toolCalls.length} 次`);
      const identities = new Set(toolCalls.map(toolCallIdentity));
      assert.equal(identities.size, 5, '两次相同调用 + 四次不同调用应得到 5 个不同身份');
      const expectedRepeats = toolCalls.length - identities.size;

      // 真实失败反例：缺 description / 空 description 的调用必须在真实工具层失败。
      const toolResults = events.filter((event) => event.type === 'tool/result');
      assert.ok(toolResults.length >= 4, `真实 bash 调用必须产生 tool/result，实际 ${toolResults.length}`);
      const errored = toolResults.filter(toolResultIsError);
      assert.ok(errored.length >= 1, '缺 description / 空 description 的真实 bash 调用必须产生 isError 的 tool/result');
      assert.ok(
        errored.some((event) => /description/i.test(toolResultText(event))),
        '失败结果正文必须指向缺失/非法 description（真实工具错误，而非环境故障）',
      );

      // 非零退出码反例：真实执行、正文 [exit code: 3]，按宿主契约不是 tool error。
      const exitResult = toolResults.find((event) => /\[exit code: 3\]/.test(toolResultText(event)));
      assert.ok(exitResult, 'exit 3 命令必须真实执行并返回 [exit code: 3]');
      assert.equal(toolResultIsError(exitResult), false, '非零退出码按原生契约以正文报告，不是 tool error');

      // 请求正文：只读 messages[].content 的文本块，并在单个请求内按行核对真实 bash 输出。
      const perRequestLines = requests.map((request) => messageTexts(request).flatMap((text) => text.split('\n')).map((line) => line.trim()));
      const probeRequestIndexes = perRequestLines
        .map((lines, index) => (lines.includes('magda-probe-1') ? index : -1))
        .filter((index) => index >= 0);
      assert.ok(probeRequestIndexes.length >= 1, '真实 bash 输出 magda-probe-1 必须进入模型可见正文');
      const lastProbe = perRequestLines[probeRequestIndexes[probeRequestIndexes.length - 1]];
      assert.ok(lastProbe.includes('magda-probe-2'), '同一请求正文必须同时包含第二次探测的真实输出');
      assert.ok(lastProbe.some((line) => /\[exit code: 3\]/.test(line)), '非零退出码标记必须出现在模型可见正文');
      assert.ok(
        perRequestLines.some((lines) => lines.includes('magda-probe-1')),
        '探测输出必须在真实工具执行后回写进请求（不是仅记录调用意图）',
      );

      // 回合末助手汇报必须进入真实事件（证明回合完整跑完，插件未阻塞循环）。
      const assistantTexts = events
        .filter((event) => event.type === 'assistant/message')
        .map((event) => eventContentText(event));
      assert.ok(
        assistantTexts.some((text) => text.includes('探测执行完毕')),
        '最终助手汇报必须记录为 assistant/message',
      );

      // 服务统计必须由真实回合驱动：before 阶段写入的状态沿用同一服务实例，不应丢失或重复。
      const summary = svc.summary();
      assert.equal(suppressedLabel, 'Negative', '回合前写入的过预测必须保持被阈值抑制为阴性');
      assert.ok(baseline.findings >= 1, '基线必须包含 before 阶段写入的 finding');
      assert.equal(summary.findings, baseline.findings, '回合前后必须是同一个真实服务实例：finding 不丢失也不重复');
      assert.equal(
        summary.suppressedByThreshold,
        baseline.suppressedByThreshold,
        '被阈值抑制的过预测计数在回合前后必须保持',
      );
      // 基线建立在 before(agent) 之后，因此只要求覆盖该回合必然发生在基线之后的工具事件。
      assert.ok(
        summary.events - baseline.events >= toolCalls.length + toolResults.length,
        `服务必须观察真实回合事件（delta=${summary.events - baseline.events}, 工具事件=${toolCalls.length + toolResults.length}）`,
      );
      assert.equal(
        summary.totalToolCalls - baseline.totalToolCalls,
        toolCalls.length,
        '服务必须按真实 tool/call 事件累计工具调用',
      );
      assert.equal(
        summary.repeatedToolCalls - baseline.repeatedToolCalls,
        expectedRepeats,
        `重复工具调用必须按真实 name+arguments 身份统计：期望 ${expectedRepeats}，实际 ${summary.repeatedToolCalls - baseline.repeatedToolCalls}`,
      );
      assert.ok(
        summary.failures - baseline.failures >= errored.length,
        `真实工具失败必须被分类计入 failures：errored=${errored.length}，failures delta=${summary.failures - baseline.failures}`,
      );
    },
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask 必须返回 {requests, events}');
}