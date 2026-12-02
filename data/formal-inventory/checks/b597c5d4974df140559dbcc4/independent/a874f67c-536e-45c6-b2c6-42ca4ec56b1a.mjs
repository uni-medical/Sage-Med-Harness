// 独立行为验收：HSD 无梯度奖励门控技能蒸馏（harness.role = evaluationFeedback）
//
// 验收依据：Entry 的能力描述（用户给出）+ 论文机制，而不是原实现的自测。
//   A. 确定性挖掘/验证切分（默认 60/40），仅用挖掘集提炼；
//   B. 差距诊断 A 操作性 / B 不可达 / C 已正确；
//   C. 候选技能库：唯一 id、触发条件 + 工具模板、规范化键去重（更新而非新增）、上限默认 5；
//   D. 奖励门控：先算空库基线 R0，再逐个单独安装候选重算 Rs，保留条件 Rs > R0 + δ（δ=0.05）
//      且任一验证题不下降 ≥2 分；否则移除且不留痕；
//   E. 审计轨迹记录 R0、Rs、逐题差值、拒绝原因，可被宿主读取。
//
// 只通过真实 ctx 服务（ctx.hsdGate / ctx.sessions）访问机制，不 import 插件源码，不依赖 Entry 版本号。

function makeSamples(n) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const id = 'q' + String(i).padStart(2, '0');
    out.push({ id, question: '问题 ' + id, gold: '金标 ' + id });
  }
  return out;
}

function sameNumArray(value, want) {
  return (
    Array.isArray(value) &&
    value.length === want.length &&
    want.every((x, i) => typeof value[i] === 'number' && Math.abs(value[i] - x) < 1e-9)
  );
}

function recordHasNum(record, want) {
  return Object.values(record).some((v) => typeof v === 'number' && Math.abs(v - want) < 1e-9);
}

function recordHasDeltas(record, want) {
  for (const v of Object.values(record)) {
    if (sameNumArray(v, want)) return true;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const inner of Object.values(v)) {
        if (sameNumArray(inner, want)) return true;
      }
    }
  }
  return false;
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'evaluationFeedback', 'Entry 必须在 harness 中声明 evaluationFeedback 角色');

  // ---------- 0. 服务真实接入 ----------
  const gate = ctx.hsdGate;
  assert.ok(gate && typeof gate === 'object', '插件必须通过 ctx.provide 暴露真实 hsdGate 服务');
  for (const method of [
    'configureDataset',
    'recordGap',
    'proposeCandidate',
    'setBaselineReward',
    'evaluateCandidate',
    'snapshot',
  ]) {
    assert.equal(typeof gate[method], 'function', 'hsdGate 缺少服务方法: ' + method);
  }
  assert.ok(gate.snapshot() && typeof gate.snapshot() === 'object', 'snapshot 必须返回可读审计快照');

  // ---------- A. 确定性挖掘/验证切分 ----------
  const ten = makeSamples(10);
  const split10 = gate.configureDataset(ten);
  assert.deepEqual(
    { mining: split10.miningCount, validation: split10.validationCount },
    { mining: 6, validation: 4 },
    '10 条样本按默认 60/40 切分应为 6/4',
  );
  const split10reversed = gate.configureDataset([...ten].reverse());
  assert.deepEqual(
    { mining: split10reversed.miningCount, validation: split10reversed.validationCount },
    { mining: 6, validation: 4 },
    '切分必须与输入顺序无关（确定性）',
  );
  const split7 = gate.configureDataset(makeSamples(7));
  assert.deepEqual(
    { mining: split7.miningCount, validation: split7.validationCount },
    { mining: 4, validation: 3 },
    '7 条样本 round(7*0.6)=4，应为 4/3',
  );
  const split3 = gate.configureDataset(makeSamples(3));
  assert.deepEqual(
    { mining: split3.miningCount, validation: split3.validationCount },
    { mining: 2, validation: 1 },
    '3 条样本 round(3*0.6)=2，应为 2/1（边界）',
  );
  assert.throws(
    () => gate.configureDataset([{ id: 'dup' }, { id: 'dup' }]),
    /duplicate/i,
    '重复样本 id 必须被拒绝（反例）',
  );
  gate.configureDataset(makeSamples(10));

  // ---------- B. 差距诊断（含反例与边界） ----------
  assert.equal(
    gate.recordGap('q00', { blindCorrect: true, goldVisible: false, fixableByLooking: false }),
    'C',
    '盲答已正确必须判为 C（与金标是否可见无关）',
  );
  assert.equal(
    gate.recordGap('q01', { blindCorrect: true, goldVisible: true, fixableByLooking: true }),
    'C',
  );
  assert.equal(
    gate.recordGap('q02', { blindCorrect: false, goldVisible: true, fixableByLooking: true }),
    'A',
    '盲答错误、金标可达且可看后修复必须判为 A（可提炼）',
  );
  assert.equal(
    gate.recordGap('q03', { blindCorrect: false, goldVisible: true, fixableByLooking: false }),
    'B',
    '盲答错误且可看后仍不可修复必须判为 B（不可达）',
  );
  assert.equal(
    gate.recordGap('q04', { blindCorrect: false, goldVisible: false, fixableByLooking: true }),
    'B',
    '金标不可达必须判为 B',
  );
  assert.throws(
    () => gate.recordGap('q05', { blindCorrect: 'true', goldVisible: true, fixableByLooking: true }),
    /boolean/,
    '非布尔诊断输入必须被拒绝（反例）',
  );
  assert.throws(() => gate.recordGap('', { blindCorrect: false, goldVisible: true, fixableByLooking: true }), /sampleId/);

  let snap = gate.snapshot();
  assert.deepEqual(
    snap.gapCounts,
    { C: 2, A: 1, B: 2 },
    '差距分类计数必须与真实诊断结果一致',
  );

  // ---------- C. 候选技能库：去重与上限 ----------
  assert.equal(
    gate.proposeCandidate({ id: 's1', trigger: 'Temporal Before', tool: 'crop_video', template: '先向前扩展窗口再定位事件前一步' }),
    'added',
    '新键候选必须入库',
  );
  assert.equal(
    gate.proposeCandidate({ id: 's1', trigger: 'TEMPORAL BEFORE', tool: 'Crop_Video', template: '向前扩展窗口（修订版）' }),
    'updated',
    '仅大小写/首尾空白不同的同一规则必须更新而非新增（规范化键去重）',
  );
  snap = gate.snapshot();
  assert.equal(snap.candidateCount, 1, '去重更新后候选数必须保持 1');
  assert.throws(
    () => gate.proposeCandidate({ id: 's9', trigger: '   ', tool: 'crop_video' }),
    /trigger|tool/i,
    '缺少触发条件的候选必须被拒绝（反例）',
  );
  for (const i of [2, 3, 4, 5]) {
    assert.equal(gate.proposeCandidate({ id: 's' + i, trigger: 't' + i, tool: 'tool' + i, template: 'rule ' + i }), 'added');
  }
  snap = gate.snapshot();
  assert.equal(snap.candidateCount, 5, '默认候选上限为 5');
  assert.equal(
    gate.proposeCandidate({ id: 's6', trigger: 't6', tool: 'tool6', template: 'rule 6' }),
    'rejected-capacity',
    '超过默认上限 5 的候选必须被拒绝（边界）',
  );
  assert.equal(gate.snapshot().candidateCount, 5, '超限拒绝不得改变候选库规模');

  // ---------- D. 奖励门控（R0 / Rs / 逐题差值） ----------
  assert.throws(
    () => gate.evaluateCandidate('s1', 3.06, [0.3, -0.2, 0.5, 0.1]),
    /baseline/i,
    '未先计算空库基线 R0 时不得评估候选（反例）',
  );
  assert.equal(gate.setBaselineReward(2.9), 2.9, '宿主必须能写入空库基线 R0');

  const deltasKeep = [0.3, -0.2, 0.5, 0.1];
  const keep = gate.evaluateCandidate('s1', 3.06, deltasKeep);
  assert.equal(keep.keep, true, 'Rs=3.06 > R0+δ=2.95 且单题最大下降 0.2 < 2，必须保留');
  assert.equal(keep.meanGate, true);
  assert.equal(keep.perQuestionGate, true);
  assert.equal(keep.worstDrop, -0.2, '必须报告最差单题差值');
  assert.deepEqual(keep.reasons, [], '保留的候选不应有拒绝原因');

  snap = gate.snapshot();
  assert.equal(snap.retainedCount, 1, '保留决策必须落库为已保留技能');
  assert.equal(snap.baselineReward, 2.9);
  assert.equal(snap.decisions.length, 1, '每次门控决策必须进入审计轨迹');

  // 边界：Rs 恰好等于 R0+δ 时不得保留（严格大于）
  const exactThreshold = 2.9 + 0.05;
  const exact = gate.evaluateCandidate('s2', exactThreshold, [0, 0]);
  assert.equal(exact.keep, false, 'Rs 恰好等于 R0+δ 必须拒绝（严格不等式边界）');
  assert.ok(exact.reasons.includes('mean-reward-gate-failed'));
  assert.equal(gate.snapshot().candidateCount, 4, '被拒绝的候选必须从候选库移除');

  // 反例可满足：被拒绝的同一规则可以重新入库（证明移除且不留痕）
  assert.equal(
    gate.proposeCandidate({ id: 's2b', trigger: 't2', tool: 'tool2', template: 'rule 2 retry' }),
    'added',
    '被拒绝的候选被移除后，同一规范化键必须能重新加入',
  );

  // 边界：均值通过但单题恰好下降 2 分必须拒绝
  const drop = gate.evaluateCandidate('s3', 3.5, [1.0, -2]);
  assert.equal(drop.meanGate, true);
  assert.equal(drop.perQuestionGate, false);
  assert.equal(drop.keep, false, '任一验证题下降恰好 2 分（≥2）必须拒绝');
  assert.ok(drop.reasons.includes('per-question-drop-gate-failed'));
  assert.equal(gate.snapshot().candidateCount, 4);

  // 反例可满足：单题不降但均值未超过 R0+δ 必须拒绝
  const noGain = gate.evaluateCandidate('s4', 2.94, [0.2, 0]);
  assert.equal(noGain.meanGate, false);
  assert.equal(noGain.keep, false);
  assert.ok(noGain.reasons.includes('mean-reward-gate-failed'));
  assert.equal(gate.snapshot().candidateCount, 3);

  // 均值由正负差值混合达成，仍需逐题判定
  const mixed = gate.evaluateCandidate('s5', 3.0, [0.5, -1]);
  assert.equal(mixed.keep, true, '均值 3.0 > 2.95 且最差 -1 > -2，必须保留');
  assert.equal(mixed.worstDrop, -1);

  snap = gate.snapshot();
  assert.equal(snap.retainedCount, 2, '保留计数必须累计真实保留的候选');
  assert.equal(snap.candidateCount, 3);
  assert.equal(snap.decisions.length, 5, '审计轨迹必须记录全部 5 次门控决策');
  const auditInputs = [
    [3.06, deltasKeep],
    [exactThreshold, [0, 0]],
    [3.5, [1.0, -2]],
    [2.94, [0.2, 0]],
    [3.0, [0.5, -1]],
  ];
  snap.decisions.forEach((record, i) => {
    const auditable = auditInputs.some(([rs, deltas]) => recordHasNum(record, rs) && recordHasDeltas(record, deltas));
    assert.ok(auditable, '第 ' + (i + 1) + ' 次决策必须记录 R0、Rs 与逐题差值');
    if (record.keep) assert.deepEqual(record.reasons, [], '保留决策不应带拒绝原因');
    else assert.ok(record.reasons.length > 0, '拒绝决策必须给出拒绝原因');
  });
  assert.equal(snap.decisions.filter((d) => d.keep).length, 2, '审计轨迹必须标明 2 次保留、3 次拒绝');

  // ---------- E. 真实会话事件观测 ----------
  const eventsBefore = gate.snapshot().events;
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, '必须创建真实会话');
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });
  await new Promise((resolve) => setImmediate(resolve));
  const eventsAfter = gate.snapshot().events;
  assert.ok(
    eventsAfter > eventsBefore,
    '机制必须在真实宿主中观察真实会话事件: ' + eventsBefore + ' -> ' + eventsAfter,
  );
  try {
    if (typeof session.setLifecycle === 'function') session.setLifecycle('dispose');
  } catch {
    // 会话清理失败不影响验收结论
  }

  return { ok: true };
}

// 真实接入检查：在一个新的真实 Profile 中用 runTask 跑真实 Agent 回合，
// 验证 evaluationFeedback 机制实际改变了后续任务的上下文（保留技能注入、拒绝技能不注入）。
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'evaluationFeedback', 'Entry 必须在 harness 中声明 evaluationFeedback 角色');
  assert.equal(typeof runTask, 'function', '集成阶段必须提供真实 runTask');

  const gate = ctx.hsdGate;
  assert.ok(gate && typeof gate.snapshot === 'function', '集成 Profile 必须装配真实 hsdGate 服务');

  const QUESTION = '问题：在凝血的血管被剪断之前，术者先做了什么？';
  const KEEP_TRIGGER = '时间前移复查';
  const KEEP_RULE = KEEP_TRIGGER + '::crop_video（把检索窗口向前扩展一段，再定位事件发生前的一步）';
  const REJECT_TRIGGER = '时间后移复查';
  const REJECT_RULE = REJECT_TRIGGER + '::crop_video（把检索窗口向后扩展）';
  const rulesById = { 'skill-before': KEEP_RULE, 'skill-after': REJECT_RULE };

  // 阶段 1：真实 Agent 盲答回合（无技能注入），机制观察该会话；宿主据轨迹做差距诊断。
  let eventsAfterTask1 = 0;
  await runTask({
    prompt: '盲答阶段：不调用工具，只依据问题作答。' + QUESTION,
    responses: ['盲答：先进行了双极电凝止血。'],
    before: async (agent) => {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, '真实任务必须运行在真实 Agent 会话上');
      const split = gate.configureDataset(makeSamples(10));
      gate.setBaselineReward(2.9);
      assert.deepEqual({ mining: split.miningCount, validation: split.validationCount }, { mining: 6, validation: 4 });
      assert.equal(gate.snapshot().validationCount, 4, '集成阶段同样按 60/40 保留验证集');
    },
    after: async (agent, { requests, events }) => {
      assert.equal(requests.length, 1, '盲答回合必须产生恰好 1 次真实模型请求');
      const text = JSON.stringify(requests[0].messages);
      assert.ok(text.includes('凝血的血管'), '真实模型请求必须携带真实任务问题');
      assert.ok(!text.includes(KEEP_TRIGGER), '盲答阶段不得预先注入任何技能规则');
      assert.ok(events.some((e) => e.type === 'turn/start') && events.some((e) => e.type === 'turn/end'));
      eventsAfterTask1 = gate.snapshot().events;
      assert.ok(eventsAfterTask1 >= 1, '机制必须在真实 Agent 回合中观察到会话事件');
    },
  });

  // 阶段 2：把真实回合暴露的差距交给机制，门控决定哪个技能可以影响下一回合。
  const gapType = gate.recordGap('q00', { blindCorrect: false, goldVisible: true, fixableByLooking: true });
  assert.equal(gapType, 'A', '盲答错误但金标可看后修复，必须进入 A 类可提炼差距');
  assert.equal(
    gate.proposeCandidate({ id: 'skill-before', trigger: KEEP_TRIGGER, tool: 'crop_video', template: KEEP_RULE }),
    'added',
  );
  assert.equal(
    gate.proposeCandidate({ id: 'skill-after', trigger: REJECT_TRIGGER, tool: 'crop_video', template: REJECT_RULE }),
    'added',
  );
  const keepDecision = gate.evaluateCandidate('skill-before', 3.06, [0.4, -0.2, 0.3]);
  const rejectDecision = gate.evaluateCandidate('skill-after', 3.4, [0.8, -2]);
  assert.equal(keepDecision.keep, true, 'Rs=3.06 > 2.95 且最差 -0.2，必须保留');
  assert.equal(rejectDecision.keep, false, '单题下降 2 分必须拒绝，即使均值 3.4 更好');
  assert.ok(rejectDecision.reasons.includes('per-question-drop-gate-failed'));

  let snap = gate.snapshot();
  assert.equal(snap.retainedCount, 1, '只能有一个技能通过门控');
  assert.equal(snap.candidateCount, 1, '被拒绝的技能必须移除，不得留在候选库');
  assert.equal(snap.decisions.length, 2, '两次门控决策都必须进入审计轨迹');
  const approvedIds = snap.decisions.filter((d) => d.keep).map((d) => d.candidateId);
  assert.deepEqual(approvedIds, ['skill-before'], '审计轨迹必须逐条标明保留/拒绝的候选');
  assert.deepEqual(
    snap.decisions.map((d) => d.keep),
    [true, false],
  );

  // 阶段 3：下一回合的上下文只由门控保留的技能构成（宿主读取审计轨迹做编排）。
  const approvedRules = approvedIds.map((id) => rulesById[id]).filter(Boolean);
  assert.equal(approvedRules.length, 1, '保留技能必须能被宿主映射回具体规则');
  await runTask({
    prompt: '检索纪律：' + approvedRules.join('；') + '。' + QUESTION + '请依据该纪律给出答案。',
    responses: ['按前移窗口复查：剪断前先以双极电凝止血。'],
    before: async () => {
      assert.equal(gate.snapshot().retainedCount, 1, '第二回合开始前机制状态必须保持');
    },
    after: async (agent, { requests }) => {
      assert.equal(requests.length, 1);
      const text = JSON.stringify(requests[0].messages);
      assert.ok(text.includes(KEEP_TRIGGER), '门控保留的技能必须真实进入下一回合上下文');
      assert.ok(!text.includes(REJECT_TRIGGER), '被门控拒绝的技能不得进入下一回合上下文');
      const events = gate.snapshot().events;
      assert.ok(events > eventsAfterTask1, '第二个真实回合必须被机制继续观察: ' + eventsAfterTask1 + ' -> ' + events);
      const finalSnap = gate.snapshot();
      assert.equal(finalSnap.retainedCount, 1);
      assert.equal(finalSnap.candidateCount, 1);
      assert.equal(finalSnap.decisions.length, 2);
    },
  });

  return { ok: true };
}