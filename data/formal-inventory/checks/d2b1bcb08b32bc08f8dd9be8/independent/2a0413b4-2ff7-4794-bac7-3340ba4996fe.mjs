// LOCKED: false
/**
 * 独立宿主行为验收（冻结）。修复者按本文件与 review.json 的接口契约实现，不得改写检查。
 *
 * 验收契约（真实 DSH 服务，名字为插件声明前缀 chatdrugEval + Service）：
 *   ctx.provide('chatdrugEvalService', svc)，通过 ctx.reflect.get('chatdrugEvalService') 读取。
 *   svc.registerTask({taskId, kind:'molecule'|'sequence'|'custom', input, property, direction,
 *                     threshold, strictThreshold?})
 *       - input 为登记的 x_in；kind=molecule 使用内置 SMILES 确定性属性判定器
 *         （hbd/hba/ringCount/heavyAtoms/rotatableBonds/polarFraction ...），kind=sequence 使用
 *         内置氨基酸组成判定器（hydrophobicFraction/chargedFraction/helixFraction/
 *         strandFraction/length）。
 *       - threshold 为 D（对话退出/反馈）阈值；strictThreshold 为 E（评价）阈值，缺省等于 threshold。
 *   svc.registerJudge(taskId, judgeFn)：宿主注入外部 oracle，覆盖该 taskId 的内置判定器。
 *       judgeFn({input, output, taskId}) -> boolean | {valid, success, reason?, metrics?}。
 *   svc.evaluate({taskId, output, input?}) -> record：
 *       {taskId, valid, success, feedback, reason, input, output,
 *        metrics:{input, output, delta, threshold, strictThreshold}}
 *       - input/output 是 x_in / x_out 字符串；metrics.input/metrics.output 是对应属性数值；
 *       - success 为 E 判定（signedDelta > strictThreshold），feedback 为 D 判定（signedDelta > threshold）；
 *       - 候选无法解析时 valid=false、reason 以 'invalid' 开头（如 'invalid-smiles'），不进命中率分母；
 *         SMILES 判定须拒绝未闭合环（如 'C1CC'），序列判定须拒绝非 20 种氨基酸字符（如 'AAAX'）；
 *       - reason ∈ {'hit','no-change','below-threshold'} ∪ /^invalid/：
 *         signedDelta<=0 => 'no-change'，0<signedDelta<=strictThreshold => 'below-threshold'。
 *   svc.summary() -> {overall:{hitRatio,total,failures:{hit,invalid,'no-change','below-threshold'}},
 *                     perTask:{taskId:{hitRatio,total,failures}}}
 *       hitRatio = success 数 / valid 数，invalid 不进分母；valid 数为 0 时 hitRatio 为 null（不虚构 0）；
 *       failures.invalid 必须统计所有 valid=false 的记录（不能落入 other）。
 *   svc.records() -> record[]（按产生顺序，含 taskId/input/output/metrics）。
 *   svc.reset()。
 *
 * 事件通路（集成检查）：插件通过 ctx.on('session/event') 观察真实 assistant/message 事件，取 assistant
 * 文本最后一行非空内容作为候选（检查中模型只回复单个候选 token，如 'CCO' / 'C1CC' / 'OCCO'），
 * 用 kind 匹配的已登记任务的 input 与判定器自动判定并累计；宿主不需要手工调用 evaluate。
 */

const SERVICE_NAME = 'chatdrugEvalService';

function requireService(ctx, assert) {
  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc, `真实 Profile 必须由已安装插件提供服务 ${SERVICE_NAME}`);
  for (const method of ['registerTask', 'registerJudge', 'evaluate', 'summary', 'records', 'reset']) {
    assert.equal(typeof svc[method], 'function', `${SERVICE_NAME}.${method} 必须是真实可调用方法`);
  }
  return svc;
}

function recordsFor(svc, taskId) {
  const list = svc.records();
  if (!Array.isArray(list)) throw new Error('records() 必须返回数组');
  return list.filter((r) => r && r.taskId === taskId);
}

function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** 模型请求正文：只读所选请求 messages[].content 的文本块，不递归收集整个对象。 */
function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return '';
  return request.messages.map(messageText).filter(Boolean).join('\n');
}

/** 会话事件正文：assistant/message 的正文在 event.data.message.content。 */
function assistantTexts(events) {
  return (Array.isArray(events) ? events : [])
    .filter((event) => event && event.type === 'assistant/message')
    .map((event) => messageText(event.data && event.data.message))
    .filter(Boolean);
}

function approx(actual, expected, eps = 1e-12) {
  return typeof actual === 'number' && Math.abs(actual - expected) <= eps;
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // 宿主可能省略 role（真实 harness 确实省略）；省略时按 Entry 绑定的角色验收，不作为失败。
  if (role !== undefined) {
    assert.equal(role, 'evaluationFeedback', 'Entry 必须按 evaluationFeedback 角色验收');
  }
  const svc = requireService(ctx, assert);
  svc.reset();

  // ---- 1. 小分子确定性判定器：SMILES 属性差分 + D/E 两档阈值 ----
  // CC (ethane) HBD=0；CCO (ethanol) HBD=1；OCCO (ethylene glycol) HBD=2。
  svc.registerTask({
    taskId: 'mol-hbd',
    kind: 'molecule',
    input: 'CC',
    property: 'hbd',
    direction: 'increase',
    threshold: 0,
    strictThreshold: 1,
  });

  const below = svc.evaluate({ taskId: 'mol-hbd', output: 'CCO' });
  assert.equal(below.valid, true, '有效 SMILES 必须记为 valid');
  assert.equal(below.input, 'CC', '记录必须保留真实 x_in');
  assert.equal(below.output, 'CCO', '记录必须保留真实候选 x_out');
  assert.equal(below.success, false, 'Δ=1 未超过 E 阈值 strictThreshold=1，不构成 E 命中');
  assert.equal(below.feedback, true, 'Δ=1 超过 D 阈值 threshold=0，D 反馈应成立（D 与 E 阈值不同）');
  assert.equal(below.reason, 'below-threshold', '未达 E 阈值须归入 below-threshold');
  assert.equal(below.metrics.input, 0, '乙烷 HBD 计为 0');
  assert.equal(below.metrics.output, 1, '乙醇 HBD 计为 1');
  assert.equal(below.metrics.delta, 1);
  assert.equal(below.metrics.threshold, 0);
  assert.equal(below.metrics.strictThreshold, 1);

  const noChange = svc.evaluate({ taskId: 'mol-hbd', output: 'CC' });
  assert.equal(noChange.valid, true);
  assert.equal(noChange.success, false);
  assert.equal(noChange.feedback, false);
  assert.equal(noChange.reason, 'no-change', 'Δ=0 须归入 no-change');

  const invalid = svc.evaluate({ taskId: 'mol-hbd', output: 'C1CC' });
  assert.equal(invalid.valid, false, '未闭合环的 SMILES（C1CC）必须记为无效输出');
  assert.match(invalid.reason, /^invalid/, '无效输出须归入 invalid，且不进命中率分母');

  const hit = svc.evaluate({ taskId: 'mol-hbd', output: 'OCCO' });
  assert.equal(hit.valid, true);
  assert.equal(hit.success, true, 'Δ=2 > strictThreshold=1 必须命中');
  assert.equal(hit.feedback, true);
  assert.equal(hit.reason, 'hit');
  assert.equal(hit.metrics.output, 2, '乙二醇 HBD 计为 2');

  // strictThreshold 缺省时 E 使用 threshold（loose 档）。
  svc.registerTask({
    taskId: 'mol-loose',
    kind: 'molecule',
    input: 'CC',
    property: 'hbd',
    direction: 'increase',
    threshold: 0,
  });
  const looseHit = svc.evaluate({ taskId: 'mol-loose', output: 'CCO' });
  assert.equal(looseHit.success, true, '未配置 strictThreshold 时 E 使用 threshold=0，Δ=1 命中');
  assert.equal(looseHit.metrics.strictThreshold, 0);

  // 环数是另一维确定性属性：环己烷（1 环）-> 十氢萘（2 环）。
  svc.registerTask({
    taskId: 'mol-ring',
    kind: 'molecule',
    input: 'C1CCCCC1',
    property: 'ringCount',
    direction: 'increase',
    threshold: 0,
  });
  const ring = svc.evaluate({ taskId: 'mol-ring', output: 'C1CCC2CCCCC2C1' });
  assert.equal(ring.valid, true);
  assert.equal(ring.metrics.input, 1);
  assert.equal(ring.metrics.output, 2);
  assert.equal(ring.success, true);

  // ---- 2. 序列判定器：组成统计与长度变化 ----
  svc.registerTask({
    taskId: 'seq-helix',
    kind: 'sequence',
    input: 'VVVVVVVVV',
    property: 'helixFraction',
    direction: 'increase',
    threshold: 0,
  });
  const helix = svc.evaluate({ taskId: 'seq-helix', output: 'AAAAAAAAA' });
  assert.equal(helix.valid, true);
  assert.equal(helix.metrics.delta, 1, '全 V 序列 helixFraction=0，全 A 序列 helixFraction=1');
  assert.equal(helix.success, true);
  assert.equal(helix.feedback, true);

  const badSeq = svc.evaluate({ taskId: 'seq-helix', output: 'AAAX' });
  assert.equal(badSeq.valid, false, '非 20 种氨基酸字符必须记为无效序列');
  assert.match(badSeq.reason, /^invalid/);

  svc.registerTask({
    taskId: 'seq-len',
    kind: 'sequence',
    input: 'VVVVVVVVV',
    property: 'length',
    direction: 'increase',
    threshold: 0,
  });
  const longer = svc.evaluate({ taskId: 'seq-len', output: 'AAAAAAAAAA' });
  assert.equal(longer.valid, true);
  assert.equal(longer.metrics.input, 9);
  assert.equal(longer.metrics.output, 10);
  assert.equal(longer.success, true, '长度变化也是可判定的序列属性');

  // ---- 3. 自定义判定器注册：宿主注入外部 oracle（不联网） ----
  let oracleInput = null;
  svc.registerTask({ taskId: 'oracle-task', kind: 'custom', input: 'CCO' });
  svc.registerJudge('oracle-task', ({ input, output }) => {
    oracleInput = input;
    if (output === 'BAD') return { valid: false, success: false, reason: 'invalid', metrics: {} };
    const hitValue = output === 'HIT-1';
    return { valid: true, success: hitValue, reason: hitValue ? 'hit' : 'no-change', metrics: { oracle: true } };
  });
  const oracleHit = svc.evaluate({ taskId: 'oracle-task', output: 'HIT-1' });
  assert.equal(oracleInput, 'CCO', '自定义 oracle 必须收到登记的 x_in');
  assert.equal(oracleHit.valid, true);
  assert.equal(oracleHit.success, true, '自定义 oracle 的判定必须真正驱动记录');
  assert.equal(oracleHit.feedback, true, '单一阈值 oracle 的 D 反馈与 success 一致');
  assert.equal(oracleHit.metrics.oracle, true, 'oracle 返回的 metrics 必须被保留');

  const oracleMiss = svc.evaluate({ taskId: 'oracle-task', output: 'NOPE' });
  assert.equal(oracleMiss.success, false);
  assert.equal(oracleMiss.reason, 'no-change');

  const oracleInvalid = svc.evaluate({ taskId: 'oracle-task', output: 'BAD' });
  assert.equal(oracleInvalid.valid, false, 'oracle 标记无效时必须记为无效输出');

  // ---- 4. 累计命中率、无效输出不进分母、按任务分组与失败分类 ----
  const summary = svc.summary();
  const mol = summary.perTask['mol-hbd'];
  assert.ok(mol, 'summary.perTask 必须按 taskId 分组');
  assert.equal(mol.total, 4);
  assert.ok(approx(mol.hitRatio, 1 / 3), 'mol-hbd 有效记录 3 条、命中 1 条 => 1/3；实际 ' + mol.hitRatio);
  assert.equal(mol.failures.invalid, 1, '无效输出必须计入 failures.invalid');
  assert.equal(mol.failures['no-change'], 1);
  assert.equal(mol.failures['below-threshold'], 1);
  assert.equal(mol.failures.hit, 1);
  assert.equal(summary.perTask['seq-helix'].total, 2);
  assert.equal(summary.perTask['seq-helix'].hitRatio, 1);
  assert.equal(summary.perTask['oracle-task'].total, 3);
  assert.ok(approx(summary.perTask['oracle-task'].hitRatio, 1 / 2));
  assert.equal(summary.overall.total, 12, '4 + 1 + 1 + 2 + 1 + 3 = 12 条记录（含无效）');
  assert.ok(approx(summary.overall.hitRatio, 6 / 9), '整体命中 6 条 / 有效 9 条 => 2/3；实际 ' + summary.overall.hitRatio);
  assert.equal(summary.overall.failures.invalid, 3);

  // 全部无效 => 命中率 null，不虚构 0。
  svc.registerTask({
    taskId: 'mol-only-invalid',
    kind: 'molecule',
    input: 'CC',
    property: 'hbd',
    direction: 'increase',
    threshold: 0,
  });
  svc.evaluate({ taskId: 'mol-only-invalid', output: 'C1CC' });
  const empty = svc.summary().perTask['mol-only-invalid'];
  assert.equal(empty.total, 1);
  assert.equal(empty.hitRatio, null, '没有有效编辑时命中率为 null，不能虚构 0');
  assert.equal(empty.failures.invalid, 1);

  // 记录本身可供 harness 的 review.checks 读取，且保留候选原文。
  const invalidRecords = recordsFor(svc, 'mol-hbd').filter((r) => r.valid === false);
  assert.equal(invalidRecords.length, 1);
  assert.match(invalidRecords[0].reason, /^invalid/);
  assert.equal(invalidRecords[0].output, 'C1CC');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  if (role !== undefined) {
    assert.equal(role, 'evaluationFeedback', 'Entry 必须按 evaluationFeedback 角色验收');
  }
  assert.equal(typeof runTask, 'function', '集成检查必须由宿主提供 runTask');
  const svc = requireService(ctx, assert);

  // ---- 阶段 1：真实 Agent 回合产出未达 E 阈值的候选，插件必须自动判定并记录 ----
  await runTask({
    prompt: '任务 mol-live 已登记输入 CC。请只回复一个候选 SMILES 字符串本身，不要任何解释。',
    responses: ['CCO'],
    before: async () => {
      svc.reset();
      svc.registerTask({
        taskId: 'mol-live',
        kind: 'molecule',
        input: 'CC',
        property: 'hbd',
        direction: 'increase',
        threshold: 0,
        strictThreshold: 1,
      });
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '真实模型请求必须存在');
      assert.ok(requests.some((request) => requestText(request).includes('mol-live')), '任务提示必须真实进入模型请求');
      assert.ok(
        assistantTexts(events).some((text) => text.includes('CCO')),
        '真实会话事件必须包含模型候选输出 CCO',
      );
      const records = recordsFor(svc, 'mol-live');
      assert.equal(records.length, 1, '每个候选编辑只应产生一条自动判定记录');
      const record = records[0];
      assert.equal(record.valid, true);
      assert.equal(record.success, false, '真实回合中 Δ=1 未超过 E 阈值，E 判定必须为失败');
      assert.equal(record.feedback, true, 'D 阈值 0 下 Δ=1 反馈成立');
      assert.equal(record.reason, 'below-threshold');
      assert.equal(record.input, 'CC');
      assert.equal(record.output, 'CCO');
      assert.equal(record.metrics.delta, 1);
      const task = svc.summary().perTask['mol-live'];
      assert.equal(task.total, 1);
      assert.equal(task.hitRatio, 0);
      assert.equal(task.failures['below-threshold'], 1);
    },
  });

  // ---- 阶段 2：真实回合产出无效候选，必须记 invalid 且不进分母 ----
  await runTask({
    prompt: '任务 mol-bad 已登记输入 CC。请只回复一个候选 SMILES 字符串本身，不要任何解释。',
    responses: ['C1CC'],
    before: async () => {
      svc.reset();
      svc.registerTask({
        taskId: 'mol-bad',
        kind: 'molecule',
        input: 'CC',
        property: 'hbd',
        direction: 'increase',
        threshold: 0,
      });
    },
    after: async (agent, { requests, events }) => {
      assert.ok(requests.some((request) => requestText(request).includes('mol-bad')));
      assert.ok(assistantTexts(events).some((text) => text.includes('C1CC')));
      const records = recordsFor(svc, 'mol-bad');
      assert.equal(records.length, 1);
      assert.equal(records[0].valid, false, '未闭合环候选必须被真实事件通路记为无效输出');
      assert.match(records[0].reason, /^invalid/);
      const task = svc.summary().perTask['mol-bad'];
      assert.equal(task.total, 1);
      assert.equal(task.hitRatio, null, '无效输出被跳过，且无有效编辑时命中率为 null');
      assert.equal(task.failures.invalid, 1);
    },
  });

  // ---- 阶段 3：真实回合产出命中候选，累计命中率必须反映成功 ----
  await runTask({
    prompt: '任务 mol-hit 已登记输入 CC。请只回复一个候选 SMILES 字符串本身，不要任何解释。',
    responses: ['OCCO'],
    before: async () => {
      svc.reset();
      svc.registerTask({
        taskId: 'mol-hit',
        kind: 'molecule',
        input: 'CC',
        property: 'hbd',
        direction: 'increase',
        threshold: 0,
        strictThreshold: 1,
      });
    },
    after: async (agent, { requests, events }) => {
      assert.ok(requests.some((request) => requestText(request).includes('mol-hit')));
      assert.ok(assistantTexts(events).some((text) => text.includes('OCCO')));
      const records = recordsFor(svc, 'mol-hit');
      assert.equal(records.length, 1);
      assert.equal(records[0].valid, true);
      assert.equal(records[0].success, true, '真实回合中 Δ=2 超过 strictThreshold=1，必须命中');
      assert.equal(records[0].reason, 'hit');
      assert.equal(records[0].metrics.output, 2);
      const task = svc.summary().perTask['mol-hit'];
      assert.equal(task.total, 1);
      assert.equal(task.hitRatio, 1);
      assert.equal(svc.summary().overall.failures.hit, 1);
    },
  });
}