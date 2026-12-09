// LOCKED: false
/**
 * 独立验收：ConfAgents 运行时评价与反馈服务（evaluationFeedback 扩展）。
 *
 * 论文依据：ConfAgents 用 conformal 门控（预测集大小 |C(x)|）决定是否升级协作，
 * α 控制 1-α 覆盖；BES = ACCnorm - Timenorm 只在同一批次内可比；消融按开关标签
 * 归因。本 Entry 的职责是“观察并反馈”这些门控决策，而不是替代 Agent 循环。
 *
 * 本检查在真实 DSH Profile 中调用已安装插件注册的真实服务；不导入旧源码、
 * 不复制自测、不构造假 ctx。集成检查在另一个全新 Profile 中运行真实 Agent 回合，
 * 并在该真实会话上验证反馈数据。
 */

const SERVICE_NAMES = ['confagentsEvalFeedback', 'confagentsEvalService'];
const DEFAULT_ALPHA = 0.05;
const DEFAULT_TARGET_SET_SIZE = 1.5;
const DEFAULT_TOLERANCE = 0.05;

function lookupService(ctx) {
  for (const name of SERVICE_NAMES) {
    let value;
    try {
      value = ctx && ctx.reflect && typeof ctx.reflect.get === 'function'
        ? ctx.reflect.get(name)
        : undefined;
    } catch {
      value = undefined;
    }
    if (value) return { name, service: value };
  }
  return { name: null, service: undefined };
}

function sessionIdOf(session) {
  if (!session) return null;
  if (typeof session.id === 'string' && session.id.length > 0) return session.id;
  if (session.header && typeof session.header.id === 'string' && session.header.id.length > 0) {
    return session.header.id;
  }
  return null;
}

function close(assert, actual, expected, message, tolerance = 1e-9) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= tolerance,
    `${message}: got ${String(actual)}, want ${String(expected)}`,
  );
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((block) => {
      if (typeof block === 'string') return block;
      if (block && typeof block === 'object' && typeof block.text === 'string') return block.text;
      return '';
    }).join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.map((message) => contentText(message && message.content)).join('\n');
}

function adviceFor(svc, coverage, avgSetSize) {
  const config = typeof svc.config === 'function' ? svc.config() : {};
  const alpha = typeof config.alpha === 'number' ? config.alpha : DEFAULT_ALPHA;
  const targetSetSize = typeof config.targetSetSize === 'number' ? config.targetSetSize : DEFAULT_TARGET_SET_SIZE;
  const tolerance = typeof config.coverageTolerance === 'number' ? config.coverageTolerance : DEFAULT_TOLERANCE;
  const targetCoverage = 1 - alpha;
  const gap = coverage - targetCoverage;
  if (gap < -tolerance) return { direction: 'decrease-alpha', alpha };
  if (avgSetSize > targetSetSize) return { direction: 'increase-alpha', alpha };
  return { direction: 'hold', alpha };
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback', 'role mismatch');
  assert.ok(ctx && typeof ctx === 'object', 'ctx required');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create required');

  const found = lookupService(ctx);
  assert.ok(
    found.service,
    `prefix-scoped feedback service must be provided (checked: ${SERVICE_NAMES.join(', ')})`,
  );
  const svc = found.service;
  for (const method of ['gateSummary', 'accuracy', 'meanElapsedMs', 'alphaAdvice', 'bes', 'ablation', 'record', 'records']) {
    assert.ok(typeof svc[method] === 'function', `service.${method} must be a real function`);
  }

  const config = typeof svc.config === 'function' ? svc.config() : {};
  const alpha = typeof config.alpha === 'number' ? config.alpha : DEFAULT_ALPHA;

  /* ---------- 1. 真实 session/event 摄入门控决策 ---------- */
  const eventSession = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const eventSid = sessionIdOf(eventSession);
  assert.ok(eventSid, 'real session id required');
  assert.ok(typeof eventSession.append === 'function', 'session.append required');

  // 真实会话事件携带门控决策字段：预测集大小 2、含真值、升级协作、正确、250ms、42 tokens。
  // 没有 step/start，因此耗时只能来自决策载荷本身。
  eventSession.append('step/end', {
    turn: 0,
    step: 0,
    predictionSetSize: 2,
    containsTruth: true,
    escalated: true,
    correct: true,
    elapsedMs: 250,
    tokens: 42,
    ablation: 'iterative-rag',
  });

  const eventSummary = svc.gateSummary(eventSid);
  assert.equal(eventSummary.count, 1, 'one gating decision must be recorded from a real session event');
  close(assert, eventSummary.coverage, 1, 'event coverage');
  close(assert, eventSummary.avgSetSize, 2, 'event average prediction-set size');
  close(assert, eventSummary.escalationRate, 1, 'event escalation rate');
  assert.equal(svc.accuracy(eventSid), 1, 'event accuracy');
  close(assert, svc.meanElapsedMs(eventSid), 250, 'event elapsed fallback');

  const eventRecords = svc.records(eventSid);
  assert.equal(eventRecords.length, 1, 'records() exposes the ingested decision');
  assert.equal(eventRecords[0].predictionSetSize, 2);
  assert.equal(eventRecords[0].containsTruth, true);
  assert.equal(eventRecords[0].escalated, true);
  assert.equal(eventRecords[0].correct, true);
  assert.equal(eventRecords[0].tokens, 42, 'token usage must be accumulated on the decision');
  assert.equal(eventRecords[0].ablation, 'iterative-rag');

  // 返回的是快照副本：外部改动不能改写服务内部状态。
  const copy = svc.records(eventSid);
  copy.length = 0;
  assert.equal(svc.gateSummary(eventSid).count, 1, 'records() must return a defensive copy');

  // 普通 step/end（无门控字段）不得进入门控统计，避免把每一步都当成决策。
  eventSession.append('step/end', { turn: 0, step: 1 });
  assert.equal(svc.gateSummary(eventSid).count, 1, 'ordinary step/end without gating payload must not be recorded');

  // 反例：门控载荷缺 containsTruth 时不能静默按 false 记入覆盖率（服务 record() 对同一
  // 非法记录是拒绝的；事件路径必须同样拒绝或忽略，否则会污染 conformal 校准漂移）。
  let malformedThrew = false;
  try {
    eventSession.append('step/end', { turn: 0, step: 2, predictionSetSize: 3, escalated: true });
  } catch {
    malformedThrew = true;
  }
  if (!malformedThrew) {
    assert.equal(
      svc.gateSummary(eventSid).count,
      1,
      'incomplete gating payload must not be silently recorded as containsTruth=false',
    );
  }

  // 服务入口对非法记录仍必须抛错（保持可用但拒绝坏数据）。
  assert.throws(
    () => svc.record(eventSid, { predictionSetSize: -1, containsTruth: true, escalated: false }),
    'negative prediction-set size must be rejected',
  );
  assert.throws(
    () => svc.record('', { predictionSetSize: 1, containsTruth: true, escalated: false }),
    'empty session id must be rejected',
  );
  assert.throws(
    () => svc.record(eventSid, { predictionSetSize: 1, containsTruth: 'yes', escalated: false }),
    'non-boolean containsTruth must be rejected',
  );
  assert.equal(svc.gateSummary(eventSid).count, 1, 'rejected records must not enter statistics');

  /* ---------- 2. 门控汇总：覆盖率 / 平均集合大小 / 升级率 / 准确率 / 耗时 ---------- */
  const aggSession = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const aggSid = sessionIdOf(aggSession);
  assert.ok(aggSid && aggSid !== eventSid, 'second real session required');

  const records = [
    { predictionSetSize: 1, containsTruth: true, escalated: false, correct: true, elapsedMs: 100, tokens: 10, ablation: 'baseline' },
    { predictionSetSize: 2, containsTruth: false, escalated: true, correct: false, elapsedMs: 200, tokens: 20, ablation: 'cp-judger' },
    { predictionSetSize: 3, containsTruth: true, escalated: true, correct: null, elapsedMs: 300, tokens: 30, ablation: 'adaptive' },
    { predictionSetSize: 4, containsTruth: true, escalated: false, correct: true, elapsedMs: 400, tokens: 40, ablation: 'baseline' },
  ];
  for (const record of records) svc.record(aggSid, record);

  const agg = svc.gateSummary(aggSid);
  assert.equal(agg.count, 4);
  close(assert, agg.coverage, 3 / 4, 'coverage = 3/4');
  close(assert, agg.avgSetSize, 10 / 4, 'avg set size = 10/4');
  close(assert, agg.escalationRate, 2 / 4, 'escalation rate = 2/4');
  close(assert, svc.accuracy(aggSid), 2 / 3, 'accuracy ignores null correct');
  close(assert, svc.meanElapsedMs(aggSid), 250, 'mean elapsed ms');
  assert.equal(svc.gateSummary(eventSid).count, 1, 'per-session buckets must stay isolated');

  /* ---------- 3. α 调参建议：覆盖不足 / 集合偏大 / 容差内 ---------- */
  const insufficient = svc.alphaAdvice('probe-session-never-used');
  assert.equal(insufficient.direction, 'hold', 'no observations must not invent an α change');
  assert.equal(insufficient.reason, 'insufficient-observations');

  const coverageExpected = adviceFor(svc, 3 / 4, 2.5);
  const coverageAdvice = svc.alphaAdvice(aggSid);
  assert.equal(coverageAdvice.direction, coverageExpected.direction, 'advice must follow observed coverage vs 1-α');
  assert.ok(coverageAdvice.suggestedAlpha > 0 && coverageAdvice.suggestedAlpha < 1, 'suggested α must stay in (0,1)');
  if (coverageAdvice.direction === 'decrease-alpha') {
    assert.ok(coverageAdvice.suggestedAlpha < alpha, 'coverage below target must lower α (more conservative gate)');
  }

  const targetSetSize = typeof config.targetSetSize === 'number' ? config.targetSetSize : DEFAULT_TARGET_SET_SIZE;
  const bigSize = Math.max(3, Math.ceil(targetSetSize + 1));
  const bigSid = 'probe-large-sets';
  svc.record(bigSid, { predictionSetSize: bigSize, containsTruth: true, escalated: true, correct: true, elapsedMs: 900, tokens: 90, ablation: 'baseline' });
  svc.record(bigSid, { predictionSetSize: bigSize, containsTruth: true, escalated: true, correct: true, elapsedMs: 900, tokens: 90, ablation: 'baseline' });
  const bigAdvice = svc.alphaAdvice(bigSid);
  assert.equal(bigAdvice.direction, 'increase-alpha', 'full coverage with oversized sets must raise α (looser gate)');
  assert.ok(bigAdvice.suggestedAlpha > 0 && bigAdvice.suggestedAlpha < 1);

  const smallSid = 'probe-small-sets';
  svc.record(smallSid, { predictionSetSize: 1, containsTruth: true, escalated: false, correct: true, elapsedMs: 500, tokens: 50, ablation: 'baseline' });
  svc.record(smallSid, { predictionSetSize: 1, containsTruth: true, escalated: false, correct: true, elapsedMs: 500, tokens: 50, ablation: 'baseline' });
  const smallAdvice = svc.alphaAdvice(smallSid);
  const smallExpected = adviceFor(svc, 1, 1);
  assert.equal(smallAdvice.direction, smallExpected.direction, 'within-tolerance full coverage must hold α');

  /* ---------- 4. BES = ACCnorm - Timenorm，批内归一化 ---------- */
  const bes = svc.bes([
    { label: 'a', accuracy: 0.4, elapsedMs: 100 },
    { label: 'b', accuracy: 0.6, elapsedMs: 200 },
    { label: 'c', accuracy: 0.9, elapsedMs: 500 },
  ]);
  assert.equal(bes.length, 3);
  close(assert, bes[0].bes, 0, 'BES a = 0', 1e-9);
  close(assert, bes[1].bes, 0.15, 'BES b = 0.15', 1e-9);
  close(assert, bes[2].bes, 0, 'BES c = 0', 1e-9);

  const flat = svc.bes([
    { label: 'p', accuracy: 0.7, elapsedMs: 100 },
    { label: 'q', accuracy: 0.7, elapsedMs: 100 },
  ]);
  close(assert, flat[0].bes, 0.5, 'constant batch normalizes to 0.5');
  close(assert, flat[1].bes, 0.5, 'constant batch normalizes to 0.5');
  assert.throws(() => svc.bes([{ label: '', accuracy: 0.5, elapsedMs: 1 }]), 'invalid BES entry must be rejected');

  /* ---------- 5. 消融归因：按标签分组，相对 baseline 差值 ---------- */
  const attribution = svc.ablation(aggSid);
  assert.equal(attribution.length, 3, 'three ablation labels observed');
  const byLabel = Object.fromEntries(attribution.map((entry) => [entry.label, entry]));
  assert.deepEqual(attribution.map((entry) => entry.label), ['adaptive', 'baseline', 'cp-judger'], 'groups sorted by label');

  assert.equal(byLabel.baseline.count, 2);
  close(assert, byLabel.baseline.accuracy, 1, 'baseline accuracy');
  close(assert, byLabel.baseline.deltaAccuracy, 0, 'baseline delta accuracy');
  close(assert, byLabel.baseline.meanElapsedMs, 250, 'baseline mean elapsed');
  close(assert, byLabel.baseline.deltaElapsedMs, 0, 'baseline delta elapsed');

  assert.equal(byLabel['cp-judger'].count, 1);
  close(assert, byLabel['cp-judger'].accuracy, 0, 'cp-judger accuracy');
  close(assert, byLabel['cp-judger'].deltaAccuracy, -1, 'cp-judger accuracy delta');
  close(assert, byLabel['cp-judger'].deltaElapsedMs, -50, 'cp-judger elapsed delta');

  assert.equal(byLabel.adaptive.count, 1);
  assert.equal(byLabel.adaptive.accuracy, null, 'adaptive accuracy null without correct labels');
  assert.equal(byLabel.adaptive.deltaAccuracy, null, 'delta null when group accuracy unjudged');
  close(assert, byLabel.adaptive.deltaElapsedMs, 50, 'adaptive elapsed delta');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback', 'role mismatch');
  assert.ok(typeof runTask === 'function', 'runTask required by the harness');

  const found = lookupService(ctx);
  assert.ok(found.service, `prefix-scoped feedback service must be provided (checked: ${SERVICE_NAMES.join(', ')})`);
  const svc = found.service;
  for (const method of ['record', 'records', 'gateSummary', 'accuracy', 'meanElapsedMs', 'alphaAdvice']) {
    assert.ok(typeof svc[method] === 'function', `service.${method} must be a real function`);
  }

  // 空会话反馈必须是 hold/insufficient；加入门控决策后必须改变。
  const emptyAdvice = svc.alphaAdvice('probe-session-never-used');
  assert.equal(emptyAdvice.direction, 'hold', 'feedback without observations must be hold');

  const seeds = [
    { predictionSetSize: 1, containsTruth: true, escalated: false, correct: true, elapsedMs: 800, tokens: 32, ablation: 'baseline' },
    { predictionSetSize: 3, containsTruth: true, escalated: true, correct: true, elapsedMs: 2400, tokens: 96, ablation: 'iterative-rag' },
    { predictionSetSize: 2, containsTruth: false, escalated: true, correct: false, elapsedMs: 1600, tokens: 64, ablation: 'cp-judger' },
  ];
  let sid = null;
  let seededAdvice = null;

  const result = await runTask({
    prompt: '请给出本次就诊的初步印象，并只回复“已记录”。',
    responses: ['已记录'],
    before(agent) {
      assert.ok(agent && agent.id, 'real agent handle with session id required');
      sid = String(agent.id);
      for (const decision of seeds) svc.record(sid, decision);

      const seeded = svc.gateSummary(sid);
      assert.equal(seeded.count, 3, 'gate decisions recorded on the real agent session');
      close(assert, seeded.coverage, 2 / 3, 'seeded coverage');
      close(assert, seeded.avgSetSize, 2, 'seeded avg set size');
      close(assert, seeded.escalationRate, 2 / 3, 'seeded escalation rate');
      close(assert, svc.accuracy(sid), 2 / 3, 'seeded accuracy');
      close(assert, svc.meanElapsedMs(sid), 1600, 'seeded mean elapsed');

      seededAdvice = svc.alphaAdvice(sid);
      const expected = adviceFor(svc, 2 / 3, 2);
      assert.equal(seededAdvice.direction, expected.direction, 'α advice must reflect the real session records');
      assert.equal(seededAdvice.direction, 'decrease-alpha', 'observed coverage 2/3 is far below 1-α');
    },
    after(agent, { requests, events }) {
      assert.equal(String(agent.id), sid, 'same real session across the turn');
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'real model request captured');
      assert.ok(requestText(requests[0]).includes('初步印象'), 'task prompt must reach the model');

      const types = (events || []).map((event) => event && event.type);
      assert.ok(types.includes('step/start'), 'real turn must emit step/start');
      assert.ok(types.includes('step/end'), 'real turn must emit step/end');

      // 真实步骤事件没有门控载荷：不得被当成决策污染反馈桶。
      const summary = svc.gateSummary(sid);
      assert.equal(summary.count, 3, 'ordinary agent steps must not pollute gating feedback');
      close(assert, summary.coverage, 2 / 3, 'feedback unchanged by ordinary steps');
      assert.equal(svc.accuracy(sid), 2 / 3, 'accuracy feedback unchanged by ordinary steps');

      const advice = svc.alphaAdvice(sid);
      assert.equal(advice.direction, 'decrease-alpha', 'feedback must remain derived from the session gate records');
      assert.equal(advice.direction, seededAdvice.direction);

      const records = svc.records(sid);
      assert.equal(records.length, 3, 'records() reflects the same three decisions');
      assert.ok(records.every((record) => typeof record.tokens === 'number' && record.tokens > 0), 'token usage preserved');
    },
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(Array.isArray(result.events), 'runTask must return events');
  assert.equal(String(sid).length > 0, true, 'integration ran on a real session');
}