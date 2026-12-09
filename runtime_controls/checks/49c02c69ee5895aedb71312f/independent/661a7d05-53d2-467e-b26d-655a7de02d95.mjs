// LOCKED: false
/**
 * 独立验收：AMD 纵向随访「离线评价反馈机制」（role = evaluationFeedback）。
 *
 * 论文依据（npj Digit. Med., AMDagent, 20 例）：决策支持单元 CU1–CU5 三分类临床适当性
 * (92/100)、病例特异期望声明完整性 (126/144)、每例固定 6 条声明证据接地 (100/120, 幻觉计数)、
 * 必需工具调用成功/遗漏/失败/非必需 (61/68)、三名评审盲法多数票一致率 (75/100) + Fleiss' κ (0.76)、
 * CU5 随访间隔 ±2 周容差、无多数共识取最保守判断，全部比例给 Wilson 95% 区间。
 *
 * 本文件只通过当前 ctx 中真实安装的插件服务与真实会话/Agent 回合验证行为，
 * 不导入被测插件源码，不构造假 ctx，不自建模拟插件。
 */

const SERVICE = 'amdEvalFeedbackService';

// 会话结束汇总的访问器名称未在声明中固定：先探测常见名，再扫描服务上无参方法。
// evaluateAll 是既有接口，不实现「会话结束时一次汇总」，因此不参与判定。
const SUMMARY_NAMES = [
  'sessionSummary',
  'turnEndSummary',
  'sessionEndSummary',
  'lastSummary',
  'finalSummary',
  'latestSummary',
  'summary',
];

const RESERVED = new Set(['register', 'get', 'list', 'evaluate', 'evaluateAll', 'observedEvents']);

function localWilson(successes, total) {
  if (total === 0) return { low: 0, high: 1 };
  const z = 1.959963984540054;
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  return { low: Math.max(0, center - margin), high: Math.min(1, center + margin) };
}

function localFleiss(matrix) {
  const m = matrix[0].length;
  const n = matrix.length;
  let pSum = 0;
  const totals = new Array(m).fill(0);
  for (const row of matrix) {
    let rowTotal = 0;
    let squares = 0;
    for (let j = 0; j < m; j += 1) {
      rowTotal += row[j];
      squares += row[j] * row[j];
      totals[j] += row[j];
    }
    pSum += (squares - m) / (m * (m - 1));
  }
  const pBar = pSum / n;
  const grand = n * m;
  let pe = 0;
  for (let j = 0; j < m; j += 1) {
    const pj = totals[j] / grand;
    pe += pj * pj;
  }
  return { kappa: pe === 1 ? 1 : (pBar - pe) / (1 - pe), pBar, pe };
}

function num(assert, value, expected, label, tol = 1e-9) {
  assert.ok(typeof value === 'number' && Number.isFinite(value), `${label} 必须是有限数值，实际 ${String(value)}`);
  assert.ok(Math.abs(value - expected) <= tol, `${label} 期望 ${expected}，实际 ${value}`);
}

function ci(assert, interval, successes, total, label) {
  assert.ok(interval && typeof interval.low === 'number' && typeof interval.high === 'number', `${label} 缺少 Wilson 区间`);
  const expected = localWilson(successes, total);
  num(assert, interval.low, expected.low, `${label}.low`, 1e-6);
  num(assert, interval.high, expected.high, `${label}.high`, 1e-6);
  const point = total === 0 ? null : successes / total;
  if (point !== null) {
    assert.ok(interval.low <= point + 1e-12 && interval.high >= point - 1e-12, `${label} 区间未覆盖点估计 ${point}`);
  }
}

function asRecord(value) {
  if (value instanceof Map) return Object.fromEntries(value);
  return value;
}

function hasAllCases(value, caseIds) {
  const record = asRecord(value);
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  return caseIds.every((id) => Object.prototype.hasOwnProperty.call(record, id));
}

function findSessionSummary(service, caseIds) {
  for (const name of SUMMARY_NAMES) {
    const fn = service[name];
    if (typeof fn !== 'function') continue;
    try {
      const value = fn.call(service);
      if (hasAllCases(value, caseIds)) return asRecord(value);
    } catch {
      /* 名字相同但语义不同的方法：继续探测下一个 */
    }
  }
  for (const name of Object.getOwnPropertyNames(service)) {
    if (RESERVED.has(name) || SUMMARY_NAMES.includes(name)) continue;
    const fn = service[name];
    if (typeof fn !== 'function' || fn.length !== 0) continue;
    try {
      const value = fn.call(service);
      if (hasAllCases(value, caseIds)) return asRecord(value);
    } catch {
      /* 非汇总方法：忽略 */
    }
  }
  return null;
}

function sixClaims(caseId, verdicts) {
  return {
    caseId,
    claims: verdicts.map((verdict, index) => ({ claimId: `${caseId}-c${index + 1}`, verdict })),
  };
}

function requestText(request) {
  const lines = [];
  for (const message of request?.messages ?? []) {
    const content = message?.content;
    if (typeof content === 'string') {
      lines.push(content);
      continue;
    }
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') lines.push(block.text);
      }
    }
  }
  return lines.join('\n');
}

function livePayload() {
  return {
    units: [
      { unitId: 'live-u1', category: 'CU2', rating: 'correct' },
      { unitId: 'live-u2', category: 'CU2', rating: 'harmful' },
      { unitId: 'live-u3', category: 'CU4', rating: 'correct' },
    ],
    completeness: [
      { caseId: 'live-k1', expected: ['疾病活动性重评', '治疗反应判读', '随访间隔计划'], addressed: ['疾病活动性重评', '随访间隔计划'] },
    ],
    grounding: [
      sixClaims('live-g1', ['grounded', 'grounded', 'grounded', 'grounded', 'ungrounded', 'incorrectly-grounded']),
    ],
    toolUse: [
      { toolId: 'live-t1', outcome: 'success' },
      { toolId: 'live-t2', outcome: 'missed' },
      { toolId: 'live-t3', outcome: 'non-required' },
    ],
    agreement: [
      { unitId: 'live-a1', category: 'CU5', system: 8, raters: [6, 6, 10] },
      { unitId: 'live-a2', category: 'CU5', system: 16, raters: [6, 6, 10] },
    ],
    kappaMatrix: [
      [3, 0, 0],
      [0, 3, 0],
      [2, 1, 0],
      [0, 1, 2],
    ],
  };
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'evaluationFeedback', '任务角色应为 evaluationFeedback');

  // ---- 0. 加载与真实服务读取 ----
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `插件服务 ${SERVICE} 未注册：插件未加载成功或服务名改变`);
  for (const method of ['register', 'get', 'list', 'evaluate', 'evaluateAll', 'observedEvents']) {
    assert.equal(typeof service[method], 'function', `${SERVICE}.${method} 必须是可调用方法`);
  }

  // ---- (1) CU1–CU5 三分类适当性 + Wilson 区间 ----
  service.register('ind-appr', {
    units: [
      { unitId: 'u1', category: 'CU1', rating: 'correct' },
      { unitId: 'u2', category: 'CU2', rating: 'correct' },
      { unitId: 'u3', category: 'CU3', rating: 'wrong' },
      { unitId: 'u4', category: 'CU4', rating: 'harmful' },
      { unitId: 'u5', category: 'CU5', rating: 'correct' },
    ],
  });
  const appr = service.evaluate('ind-appr').appropriateness;
  assert.equal(appr.total, 5, '适当性分母应为 5 个决策支持单元');
  assert.equal(appr.overall.total, 5);
  assert.equal(appr.overall.correct, 3);
  assert.equal(appr.overall.wrong, 1);
  assert.equal(appr.overall.harmful, 1);
  num(assert, appr.overall.appropriateRate, 0.6, 'appropriateRate');
  ci(assert, appr.overall.appropriateCI, 3, 5, 'appropriateCI');
  assert.equal(appr.categories.CU1.total, 1, 'CU1 应单独汇总');
  assert.equal(appr.categories.CU3.wrong, 1);
  assert.equal(appr.categories.CU4.harmful, 1);
  assert.equal(appr.categories.CU5.total, 1);
  ci(assert, appr.categories.CU2.appropriateCI, 1, 1, 'CU2.appropriateCI');

  // ---- (2) 病例特异期望声明完整性 ----
  service.register('ind-complete', {
    completeness: [
      { caseId: 'case-a', expected: ['x', 'y', 'z'], addressed: ['x', 'z'] },
      { caseId: 'case-b', expected: ['p', 'q'], addressed: ['p', 'q'] },
    ],
  });
  const comp = service.evaluate('ind-complete').completeness;
  assert.equal(comp.expectedTotal, 5, '期望声明总数应为 3 + 2');
  assert.equal(comp.coveredTotal, 4);
  num(assert, comp.coverageRate, 0.8, 'coverageRate');
  ci(assert, comp.coverageCI, 4, 5, 'coverageCI');
  const caseA = comp.perCase.find((entry) => entry.caseId === 'case-a');
  assert.deepEqual(caseA.missing, ['y'], '未覆盖声明必须逐条列出');
  assert.equal(caseA.complete, false);
  assert.equal(comp.perCase.find((entry) => entry.caseId === 'case-b').complete, true);

  // ---- (3) 每例固定条数声明的证据接地审计 ----
  service.register('ind-ground', {
    grounding: [
      sixClaims('g-a', ['grounded', 'grounded', 'grounded', 'grounded', 'grounded', 'ungrounded']),
      sixClaims('g-b', ['grounded', 'grounded', 'grounded', 'grounded', 'incorrectly-grounded', 'ungrounded']),
    ],
  });
  const ground = service.evaluate('ind-ground').grounding;
  assert.equal(ground.total, 12, '两例 × 固定 6 条声明');
  assert.equal(ground.grounded, 9);
  assert.equal(ground.ungrounded, 2);
  assert.equal(ground.incorrectlyGrounded, 1);
  num(assert, ground.groundingRate, 0.75, 'groundingRate');
  ci(assert, ground.groundingCI, 9, 12, 'groundingCI');
  assert.equal(ground.hallucinationCount, 3, '幻觉计数应为 ungrounded + incorrectly-grounded');

  // ---- (4) 必需工具调用统计 ----
  service.register('ind-tools', {
    toolUse: [
      { toolId: 't1', outcome: 'success' },
      { toolId: 't2', outcome: 'success' },
      { toolId: 't3', outcome: 'missed' },
      { toolId: 't4', outcome: 'failed' },
      { toolId: 't5', outcome: 'non-required' },
      { toolId: 't6', outcome: 'non-required' },
    ],
  });
  const tools = service.evaluate('ind-tools').toolUse;
  assert.equal(tools.required, 4, '必需调用分母 = success + missed + failed');
  assert.equal(tools.success, 2);
  assert.equal(tools.missed, 1);
  assert.equal(tools.failed, 1);
  assert.equal(tools.nonRequired, 2, '非必需调用单独计数，不进分母');
  num(assert, tools.successRate, 0.5, 'toolUse.successRate');
  ci(assert, tools.successCI, 2, 4, 'toolUse.successCI');

  // ---- (5) 多数票 / 最保守裁决 / CU5 容差 / Fleiss κ ----
  service.register('ind-agree', {
    agreement: [
      { unitId: 'a1', category: 'CU4', system: 'extend', raters: ['extend', 'extend', 'continue'] },
      { unitId: 'a2', category: 'CU4', system: 'shorten-interval', raters: ['extend', 'continue', 'shorten-interval'] },
      { unitId: 'a3', category: 'CU5', system: 8, raters: [6, 6, 10] },
      { unitId: 'a4', category: 'CU5', system: 12, raters: [6, 6, 10] },
    ],
    kappaMatrix: [
      [3, 0, 0],
      [0, 3, 0],
      [2, 1, 0],
      [0, 1, 2],
      [1, 2, 0],
      [3, 0, 0],
    ],
  });
  const agree = service.evaluate('ind-agree');
  assert.equal(agree.agreement.total, 4);
  assert.equal(agree.agreement.agree, 3, 'a1/a2/a3 一致，a4 超出 ±2 周容差');
  num(assert, agree.agreement.agreementRate, 0.75, 'agreementRate');
  ci(assert, agree.agreement.agreementCI, 3, 4, 'agreementCI');
  assert.equal(agree.agreement.categories.CU5.total, 2);
  assert.equal(agree.agreement.categories.CU5.agree, 1, 'CU5 容差比较：|8-6|≤2 一致，|12-6|>2 不一致');
  const adjudications = agree.agreement.adjudications ?? [];
  assert.equal(adjudications.length, 1, '无多数共识的单元必须留下裁决记录');
  assert.equal(adjudications[0].unitId, 'a2');
  assert.equal(adjudications[0].chosen, 'shorten-interval', '无多数共识应取最保守判断');
  assert.equal(adjudications[0].reason, 'no-majority');
  const expectedKappa = localFleiss(agree.kappaMatrix ? agree.kappaMatrix : [
    [3, 0, 0],
    [0, 3, 0],
    [2, 1, 0],
    [0, 1, 2],
    [1, 2, 0],
    [3, 0, 0],
  ]);
  assert.ok(agree.kappa, '应输出 Fleiss κ');
  num(assert, agree.kappa.kappa, expectedKappa.kappa, 'fleissKappa.kappa', 1e-9);

  // 容差是真实参数：把容差设为 0，同一数据下 a3 应变为不一致。
  service.register('ind-tolerance', {
    toleranceWeeks: 0,
    agreement: [
      { unitId: 'b1', category: 'CU5', system: 8, raters: [6, 6, 10] },
      { unitId: 'b2', category: 'CU5', system: 6, raters: [6, 6, 10] },
    ],
  });
  const tol0 = service.evaluate('ind-tolerance').agreement;
  assert.equal(tol0.agree, 1, '容差 0 时只有完全相同的间隔算一致');

  // ---- 输入变化必须改变输出（非恒真） ----
  service.register('ind-alt', {
    units: [{ unitId: 'only', category: 'CU2', rating: 'wrong' }],
    toolUse: [{ toolId: 'only-tool', outcome: 'missed' }],
  });
  const alt = service.evaluate('ind-alt');
  assert.equal(alt.appropriateness.overall.correct, 0);
  num(assert, alt.appropriateness.overall.appropriateRate, 0, 'alternate.appropriateRate');
  num(assert, alt.toolUse.successRate, 0, 'alternate.toolUse.successRate');
  assert.equal(alt.completeness, undefined, '未登记的维度不应凭空出现');
  assert.equal(alt.grounding, undefined);
  assert.equal(alt.agreement, undefined);
  assert.deepEqual(service.evaluate('ind-appr').appropriateness.overall.correct, 3, '先登记的样例仍保持一致');

  // 空载荷边界
  service.register('ind-empty', {});
  assert.deepEqual(service.evaluate('ind-empty'), {}, '空登记不产生任何维度，也不应抛出');

  // evaluateAll 必须覆盖全部登记并逐例一致
  const all = service.evaluateAll();
  for (const caseId of service.list()) {
    assert.ok(Object.prototype.hasOwnProperty.call(all, caseId), `evaluateAll 应包含 ${caseId}`);
    assert.equal(JSON.stringify(all[caseId]), JSON.stringify(service.evaluate(caseId)), `evaluateAll 与 evaluate 对 ${caseId} 应一致`);
  }
  assert.equal(service.get('ind-empty') !== null, true, 'get 应返回已登记载荷');
  assert.equal(service.get('missing'), null);

  // ---- 反例 / 输入校验 ----
  assert.throws(() => service.register('', {}), TypeError, '空 caseId 必须拒绝');
  assert.throws(() => service.evaluate('no-such-case'), /unknown caseId/, '未登记 caseId 必须拒绝');
  assert.throws(
    () => service.register('bad-dup', {
      units: [
        { unitId: 'd', category: 'CU1', rating: 'correct' },
        { unitId: 'd', category: 'CU1', rating: 'wrong' },
      ],
    }),
    /duplicate unitId/,
    '重复 unitId 必须拒绝',
  );
  assert.throws(
    () => service.register('bad-rating', { units: [{ unitId: 'r', category: 'CU1', rating: 'adequate' }] }),
    TypeError,
    '非法三分类评级必须拒绝',
  );
  assert.throws(
    () => service.register('bad-claims', { grounding: [{ caseId: 'g', claims: sixClaims('g', []).claims.slice(0, 5) }] }),
    RangeError,
    '每例声明条数低于固定 6 条必须拒绝',
  );
  assert.throws(
    () => service.register('bad-tool', { toolUse: [{ toolId: 'dup', outcome: 'success' }, { toolId: 'dup', outcome: 'missed' }] }),
    /duplicate toolId/,
    '重复 toolId 必须拒绝',
  );
  assert.throws(
    () => service.register('bad-cu5', { agreement: [{ unitId: 'n', category: 'CU5', system: '一周后', raters: [6, 6, 10] }] }),
    TypeError,
    'CU5 非数值间隔必须拒绝',
  );

  // ---- 真实会话事件观察（ctx.on('session/event')） ----
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && session.id, '应能创建真实会话');
  const baseline = service.observedEvents().length;
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  const observed = service.observedEvents();
  assert.ok(observed.length >= baseline + 2, `插件应观察到真实会话事件（${baseline} → ${observed.length}）`);
  const own = observed.filter((event) => event.sessionId === session.id);
  assert.ok(own.some((event) => event.type === 'step/start'), '观察记录应带真实 sessionId 与事件类型');
  assert.ok(own.some((event) => event.type === 'step/end'));

  // ---- 会话结束的确定性汇总 ----
  session.append('turn/start', { turn: 0 });
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });
  const caseIds = service.list();
  assert.ok(caseIds.length > 0, '汇总前应有已登记评价输入');
  const summary = findSessionSummary(service, caseIds);
  assert.ok(
    summary,
    '未发现「会话结束时对已登记评价输入的一次确定性汇总」访问器：需在 turn/end 后暴露涵盖全部已登记 caseId 的汇总（既有 evaluateAll 不算）',
  );
  const summaryAgain = findSessionSummary(service, caseIds);
  assert.equal(JSON.stringify(summary), JSON.stringify(summaryAgain), '会话结束汇总必须确定性可重放');
  assert.deepEqual(Object.keys(summary).sort(), [...caseIds].sort(), '汇总键集应等于已登记 caseId 集合');
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback', '任务角色应为 evaluationFeedback');
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `插件服务 ${SERVICE} 未注册：插件未加载成功或服务名改变`);
  assert.equal(typeof service.register, 'function', `${SERVICE}.register 必须是可调用方法`);

  const caseId = 'live-amd-followup-case';
  let sessionId = null;
  let observedBeforeTurn = 0;
  let bashDefinition = null;

  const before = (agent) => {
    assert.ok(agent && typeof agent === 'object', 'before 阶段应收到真实 Agent');
    const definitions = ctx.tools.definitions(agent);
    assert.ok(Array.isArray(definitions) && definitions.length > 0, '当前 Agent 应能看到真实工具定义');
    bashDefinition = definitions.find((definition) => definition.name === 'bash');
    assert.ok(bashDefinition, '当前 Profile 应提供 bash 工具');
    const schema = bashDefinition.parameters ?? bashDefinition.inputSchema ?? {};
    const properties = schema.properties ?? {};
    assert.ok(properties.command, 'bash 定义应声明 command 参数');
    assert.ok(properties.description, 'bash 定义应声明 description 参数');
    const required = schema.required ?? [];
    assert.ok(required.includes('command'), 'bash.command 必须是必填参数');
    assert.ok(required.includes('description'), 'bash.description 必须是必填参数');

    const session = agent.session;
    assert.ok(session, '真实 Agent 必须挂载真实 session');
    sessionId = session.id ?? session.sessionId ?? agent.sessionId ?? null;
    assert.ok(sessionId, 'before 阶段应取得真实会话 id');

    // 真实服务调用：登记本回合的评价输入
    service.register(caseId, livePayload());
    assert.equal(service.get(caseId) !== null, true, '登记后应能读回评价输入');
    observedBeforeTurn = service.observedEvents().filter((event) => event.sessionId === sessionId).length;
    assert.equal(
      findSessionSummary(service, [caseId]),
      null,
      '真实回合结束前不应已存在会话结束汇总（汇总必须由会话结束驱动）',
    );
  };

  const after = (agent, { requests, events }) => {
    // 真实模型请求
    assert.ok(Array.isArray(requests) && requests.length >= 1, '真实回合应产生至少一次模型请求');
    const promptText = requestText(requests[0]);
    assert.ok(promptText.includes('shell 探针'), '模型请求正文应包含本轮用户指令');
    assert.equal((promptText.match(/shell 探针/g) ?? []).length, 1, '单次请求正文中用户指令不应被重复注入');

    // 真实会话事件
    assert.ok(Array.isArray(events) && events.length > 0, '真实回合应产生会话事件');
    const types = new Set(events.map((event) => event.type));
    assert.ok(types.has('user/message'), '回合应包含真实 user/message 事件');
    assert.ok(types.has('tool/call'), '回合应包含真实 tool/call 事件');
    assert.ok(types.has('tool/result'), '回合应包含真实 tool/result 事件');
    assert.ok(types.has('turn/end'), '回合应以 turn/end 结束');
    const toolResults = events.filter((event) => event.type === 'tool/result');
    assert.ok(
      JSON.stringify(toolResults[0]).includes('amd-eval-probe-ok'),
      '真实工具结果应包含 shell 探针输出，而不是参数/环境错误',
    );

    // 插件对真实会话事件的观察：必须在回合内增长
    const observed = service.observedEvents().filter((event) => event.sessionId === sessionId);
    assert.ok(
      observed.length > observedBeforeTurn,
      `插件应观察到本回合真实会话事件（${observedBeforeTurn} → ${observed.length}）`,
    );
    assert.ok(observed.some((event) => event.type === 'tool/result'), '插件应观察到真实 tool/result');
    assert.ok(observed.some((event) => event.type === 'turn/end'), '插件应观察到 turn/end');

    // 会话结束汇总：真实回合结束后出现，且确定可重放
    const summary = findSessionSummary(service, [caseId]);
    assert.ok(summary, '真实回合结束后应提供涵盖已登记输入的确定性汇总');
    assert.equal(
      JSON.stringify(summary),
      JSON.stringify(findSessionSummary(service, [caseId])),
      '会话结束汇总必须确定性可重放',
    );

    // 独立复核评价数值（与登记输入一致，而非常量）
    const evaluated = service.evaluate(caseId);
    assert.equal(evaluated.appropriateness.overall.total, 3);
    assert.equal(evaluated.appropriateness.overall.correct, 2);
    assert.equal(evaluated.appropriateness.overall.harmful, 1);
    num(assert, evaluated.appropriateness.overall.appropriateRate, 2 / 3, 'live.appropriateRate');
    assert.equal(evaluated.completeness.coveredTotal, 2);
    assert.deepEqual(evaluated.completeness.perCase[0].missing, ['治疗反应判读']);
    assert.equal(evaluated.grounding.total, 6);
    assert.equal(evaluated.grounding.hallucinationCount, 2);
    assert.equal(evaluated.toolUse.required, 2);
    assert.equal(evaluated.toolUse.nonRequired, 1);
    num(assert, evaluated.toolUse.successRate, 0.5, 'live.toolUse.successRate');
    assert.equal(evaluated.agreement.agree, 1, '8 与多数票 6 相差 2 周，在默认容差内');
    num(assert, evaluated.agreement.agreementRate, 0.5, 'live.agreementRate');
    assert.equal(evaluated.kappa !== undefined, true, '应输出 Fleiss κ');
  };

  const result = await runTask({
    prompt: '请执行 shell 探针并报告输出：运行 printf 打印 amd-eval-probe-ok。',
    responses: [
      { tool: 'bash', arguments: { description: '打印 AMD 评价探针标记', command: "printf 'amd-eval-probe-ok\\n'" } },
      '探针输出为 amd-eval-probe-ok。',
    ],
    before,
    after,
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask 应返回真实 requests 与 events');
  assert.ok(result.requests.length >= 2, '工具调用后应再次请求模型完成回合');
  assert.ok(result.events.length > 0, '真实回合应产生会话事件');
}