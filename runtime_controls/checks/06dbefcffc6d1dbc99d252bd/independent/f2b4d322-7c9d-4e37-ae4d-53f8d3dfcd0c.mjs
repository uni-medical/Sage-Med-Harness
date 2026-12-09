// LOCKED: false
/**
 * 独立验收：ICDAGENT 论文的评价反馈机制。
 * 论文依据：rationale-aware reward（Eq.2，Qs∈{0.2,0.4,0.6,0.8} 调制奖励/惩罚幅度）、
 * 三档解释评级（Incorrect / Partially Correct / Fully Correct）、FCR/PCR/IR 聚合、
 * 以及把真实会话中的 rationale 投影为可读取评价记录。
 * 只通过当前 Profile 中真实注册的服务与会话断言，不导入插件源码或自测。
 */

const SERVICE_NAME = 'icdagentEvalService';

function close(assert, actual, expected, message) {
  assert.equal(typeof actual, 'number', `${message}: reward must be a number, got ${String(actual)}`);
  assert.ok(Math.abs(actual - expected) < 1e-12, `${message}: expected ${expected}, got ${actual}`);
}

function uuid() {
  return globalThis.crypto.randomUUID();
}

async function realSession(ctx) {
  return await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
}

function assistantEvent(text) {
  return {
    type: 'assistant/message',
    data: {
      turn: 0,
      step: 0,
      message: {
        id: 'independent-' + uuid(),
        role: 'assistant',
        content: [{ type: 'text', text }],
        source: { kind: 'model', provider: 'independent-check', model: 'deterministic' },
      },
      stream: [],
    },
    opts: { surfaceOp: 'append' },
  };
}

/** 数据：真实宿主 ctx 与已注册评价服务；算法：奖励公式、三档评级、FCR/PCR/IR 聚合与真实会话事件投影。 */
export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'evaluationFeedback');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `真实 Profile 中应注册 ${SERVICE_NAME}`);
  for (const method of ['recordRating', 'recordReward', 'list', 'summary', 'clear']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} must be callable`);
  }

  const session = await realSession(ctx);
  assert.equal(typeof session.id, 'string');

  // 1) 论文 Eq.2：四象限 × 两个质量档位，奖励/惩罚幅度必须随 Qs 变化。
  const quadrants = [
    { ypred: 1, ylabel: 1, qs: 0.8, expected: 1.8 },
    { ypred: 0, ylabel: 0, qs: 0.8, expected: 1.2 },
    { ypred: 1, ylabel: 0, qs: 0.8, expected: -0.2 },
    { ypred: 0, ylabel: 1, qs: 0.8, expected: -0.8 },
    { ypred: 1, ylabel: 1, qs: 0.2, expected: 1.2 },
    { ypred: 0, ylabel: 0, qs: 0.2, expected: 1.8 },
    { ypred: 1, ylabel: 0, qs: 0.2, expected: -0.8 },
    { ypred: 0, ylabel: 1, qs: 0.2, expected: -0.2 },
  ];
  for (const q of quadrants) {
    const entry = service.recordReward({
      sessionId: session.id,
      code: 'E11.9',
      ypred: q.ypred,
      ylabel: q.ylabel,
      qs: q.qs,
    });
    assert.equal(entry.kind, 'reward');
    close(assert, entry.reward, q.expected, `Eq.2 ypred=${q.ypred} ylabel=${q.ylabel} qs=${q.qs}`);
  }
  // 同一预测/标签对在不同 Qs 下必须给出不同奖励，证明 Qs 真的进入计算。
  assert.ok(
    Math.abs(service.list(session.id)[0].reward - service.list(session.id)[4].reward) > 0.5,
    'Qs must change the magnitude of the rationale-aware reward',
  );

  // 2) 拒绝路径：非法二元标签与越界质量分不得被静默接受。
  assert.throws(() => service.recordReward({ sessionId: session.id, code: 'X', ypred: 2, ylabel: 1, qs: 0.5 }), TypeError);
  assert.throws(() => service.recordReward({ sessionId: session.id, code: 'X', ypred: 1, ylabel: 1, qs: 1.5 }), RangeError);
  assert.throws(() => service.recordReward({ sessionId: session.id, code: 'X', ypred: 1, ylabel: 1, qs: Number.NaN }), TypeError);

  // 3) 三档解释评级：评级→质量分映射与非法评级拒绝。
  const ratingSession = await realSession(ctx);
  const ratingMap = [['Incorrect', 0.2], ['Partially Correct', 0.6], ['Fully Correct', 0.8]];
  for (const [rating, quality] of ratingMap) {
    const entry = service.recordRating({ sessionId: ratingSession.id, code: 'I25.10', rating, rationale: 'evidence' });
    assert.equal(entry.rating, rating);
    assert.equal(entry.qualityScore, quality, `rating ${rating} must map to Qs ${quality}`);
  }
  assert.throws(
    () => service.recordRating({ sessionId: ratingSession.id, code: 'I25.10', rating: 'Bogus' }),
    TypeError,
    'unknown rating must be rejected',
  );

  // 4) FCR/PCR/IR 聚合：独立验算比例，不沿用实现注释里的数字。
  const aggSession = await realSession(ctx);
  for (const rating of ['Fully Correct', 'Fully Correct', 'Partially Correct', 'Incorrect']) {
    service.recordRating({ sessionId: aggSession.id, code: 'E11.9', rating, rationale: 'evidence' });
  }
  const agg = service.summary(aggSession.id);
  assert.equal(agg.total, 4);
  assert.equal(agg.fcr, 2 / 4);
  assert.equal(agg.pcr, 3 / 4);
  assert.equal(agg.ir, 1 / 4);

  const agg2Session = await realSession(ctx);
  for (const rating of ['Fully Correct', 'Partially Correct', 'Partially Correct', 'Incorrect', 'Incorrect']) {
    service.recordRating({ sessionId: agg2Session.id, code: 'I25.10', rating, rationale: 'evidence' });
  }
  const agg2 = service.summary(agg2Session.id);
  assert.equal(agg2.total, 5);
  assert.equal(agg2.fcr, 1 / 5);
  assert.equal(agg2.pcr, 3 / 5);
  assert.equal(agg2.ir, 2 / 5);

  // 5) 真实会话事件投影：真实 assistant/message 里的 rationale 必须成为可读取记录；
  //    不含 |CODE| 的真实消息不得凭空产生评级记录（反例）。
  const projSession = await realSession(ctx);
  assert.equal(service.list(projSession.id).length, 0);
  projSession.append('assistant/message', assistantEvent('|E11.9| is supported by DMII documented as diet controlled.').data, { surfaceOp: 'append' });
  const projected = service.list(projSession.id);
  assert.ok(projected.length >= 1, '真实 assistant/message 中的 rationale 必须被投影为评价记录');
  assert.equal(projected[projected.length - 1].code, 'E11.9');
  assert.ok(
    typeof projected[projected.length - 1].rationale === 'string' &&
      projected[projected.length - 1].rationale.includes('DMII'),
    '投影记录必须保留 rationale 正文证据',
  );

  const beforeNegative = service.list(projSession.id).length;
  projSession.append('assistant/message', assistantEvent('No ICD code appears in this message.').data, { surfaceOp: 'append' });
  assert.equal(
    service.list(projSession.id).length,
    beforeNegative,
    '不含 |CODE| 的真实消息不得产生新的评级记录',
  );
}

/** 数据：一个全新真实 DSH Profile 的确定性 Agent 回合；算法：断言真实 rationale 经插件投影为评价记录，并可在同会话计算奖励。 */
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'evaluationFeedback');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service.recordReward === 'function', `真实 Profile 中应注册 ${SERVICE_NAME}`);

  let beforeCount = 0;
  const result = await runTask({
    prompt: '为以下病例生成 ICD 编码与理由：患者 2 型糖尿病，饮食控制，无并发症。',
    responses: ['|E11.9| is supported by DMII documented as diet controlled in the note.'],
    before(agent) {
      assert.equal(typeof agent.id, 'string');
      service.clear(agent.id);
      beforeCount = service.list(agent.id).length;
    },
    after(agent, { requests, events }) {
      // 机制要求进入模型可见上下文：只读所选请求 messages[].content 的文本块，不递归收集元数据。
      const visibleText = requests.flatMap((request) =>
        (request.messages ?? []).flatMap((message) =>
          Array.isArray(message.content)
            ? message.content.filter((block) => block && block.type === 'text').map((block) => block.text)
            : [],
        ),
      );
      assert.ok(visibleText.some((text) => typeof text === 'string' && text.includes('2 型糖尿病')), '任务输入必须进入真实模型请求');

      // 真实事件：assistant/message 的正文在 event.data.message.content。
      const assistantText = events
        .filter((event) => event.type === 'assistant/message')
        .flatMap((event) => (event.data?.message?.content ?? []).filter((block) => block?.type === 'text').map((block) => block.text))
        .join('\n');
      assert.match(assistantText, /\|E11\.9\|/);

      // 断言 1：真实 Agent 回合改变了评价记录状态，且编码与 rationale 来自实际会话。
      const records = service.list(agent.id);
      assert.ok(records.length > beforeCount, '真实 Agent 回合的 rationale 必须被插件投影为新的评价记录');
      const last = records[records.length - 1];
      assert.equal(last.code, 'E11.9');
      assert.ok(typeof last.rationale === 'string' && last.rationale.length > 0);

      // 断言 2：同一真实会话中，插件奖励服务按论文公式响应输入变化。
      const rewardEntry = service.recordReward({ sessionId: agent.id, code: 'E11.9', ypred: 1, ylabel: 0, qs: 0.2 });
      close(assert, rewardEntry.reward, -0.8, 'integration Eq.2 ypred=1 ylabel=0 qs=0.2');
      const summary = service.summary(agent.id);
      assert.ok(summary.rewardCount >= 1, 'summary must reflect the recorded reward');
      assert.ok(summary.total >= 1, 'projected rating must count toward FCR/PCR/IR aggregation');
    },
  });

  assert.ok(result.requests.length >= 1, 'integration task must produce real model requests');
  assert.ok(result.events.some((event) => event.type === 'turn/end'), 'integration task must complete a real turn');
}