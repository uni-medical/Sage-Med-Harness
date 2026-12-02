// LOCKED: false
/**
 * 独立验收：BioMedAgent Win-score 里程碑评估与反馈服务（role=evaluationFeedback）。
 * 只调用插件在真实宿主注册的服务（ctx.reflect.get）与真实 session；不导入插件自测、
 * 不伪造 ctx、不调用外部模型。数值期望均按定义独立验算。
 */
const SERVICE = 'biomedagentWinScoreEval';

function readService(ctx) {
  try {
    return ctx.reflect.get(SERVICE);
  } catch {
    return undefined;
  }
}

/** 只读取单条消息 content 中的文本块，不递归收集整个请求对象。 */
function textOf(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function requireService(ctx, assert) {
  const service = readService(ctx);
  assert.ok(service, `真实宿主应暴露 ${SERVICE} 服务`);
  for (const method of [
    'registerTask',
    'getTask',
    'evaluate',
    'summary',
    'feedback',
    'events',
    'scoreMcq',
    'compareAutoWithManual',
  ]) {
    assert.equal(typeof service[method], 'function', `${SERVICE}.${method} 必须是函数`);
  }
  return service;
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'evaluationFeedback');
  const service = requireService(ctx, assert);

  // ---- 里程碑登记与 Win score：输入变化必须对应数值/状态变化 ----
  assert.deepEqual(service.registerTask('T1', ['align', 'dedup', 'call', 'annotate']), {
    taskId: 'T1',
    milestoneCount: 4,
  });
  assert.deepEqual(
    service.getTask('T1').map((m) => m.id),
    ['align', 'dedup', 'call', 'annotate'],
    '里程碑应按登记顺序保存',
  );
  assert.deepEqual(service.registerTask('T2', [{ id: 'load' }, { id: 'report', label: '报告' }]), {
    taskId: 'T2',
    milestoneCount: 2,
  });
  assert.equal(service.getTask('T2')[1].label, '报告', '对象里程碑的 label 应保留');

  const partial = service.evaluate('T1', ['align']);
  assert.equal(partial.winScore, 0.25, '1/4 里程碑 = 0.25');
  assert.equal(partial.achievedCount, 1);
  assert.equal(partial.totalCount, 4);
  assert.equal(partial.status, 'failed', 'Win < 1 记为 failed');
  assert.deepEqual(partial.missing, ['dedup', 'call', 'annotate'], '缺失清单须为未达成里程碑');

  const none = service.evaluate('T1', []);
  assert.equal(none.winScore, 0);
  assert.equal(none.status, 'failed');
  assert.equal(none.missing.length, 4);

  const full = service.evaluate('T1', ['annotate', 'call', 'dedup', 'align']);
  assert.equal(full.winScore, 1, '全部达成 = 1');
  assert.equal(full.status, 'success');
  assert.deepEqual(full.missing, []);

  const duplicated = service.evaluate('T1', ['align', 'align']);
  assert.equal(duplicated.achievedCount, 1, '重复达成项只计一次');
  assert.equal(duplicated.winScore, 0.25);

  assert.throws(() => service.evaluate('T1', ['not-registered']), RangeError, '未登记里程碑须拒绝');
  assert.throws(() => service.registerTask('T1', ['x']), RangeError, '重复登记任务须拒绝');
  assert.throws(() => service.evaluate('missing-task', []), RangeError, '未知任务须拒绝');
  assert.throws(() => service.registerTask('T3', []), TypeError, '空里程碑须拒绝');

  const halfOfT2 = service.evaluate('T2', ['load']);
  assert.equal(halfOfT2.winScore, 0.5);
  assert.equal(halfOfT2.status, 'failed');

  // ---- 成功率汇总独立验算：5 条记录 [0.25, 0, 1, 0.25, 0.5] ----
  const summary = service.summary();
  assert.equal(summary.total, 5);
  assert.equal(summary.success, 1);
  assert.equal(summary.failed, 4);
  assert.equal(summary.successRate, 0.2);
  assert.ok(Math.abs(summary.meanWinScore - 0.4) < 1e-12, 'meanWinScore 应为 2.0/5 = 0.4');

  // ---- 反馈信号：失败任务与未达成里程碑 ----
  const feedback = service.feedback();
  assert.equal(feedback.failedCount, 4, '未达成 Win=1 的记录都应进入反馈');
  assert.deepEqual(
    feedback.failed.map((f) => f.taskId),
    ['T1', 'T1', 'T1', 'T2'],
  );
  assert.deepEqual(feedback.failed[0].missing, ['dedup', 'call', 'annotate']);
  assert.equal(feedback.failed[3].winScore, 0.5);

  // ---- MCQ 五选项、全对才计 1（不告知单选/多选）----
  const options = ['A', 'B', 'C', 'D', 'E'];
  const mcq = service.scoreMcq(
    [
      { id: 'q1', options, correct: ['B'] },
      { id: 'q2', options, correct: ['A', 'E'] },
      { id: 'q3', options, correct: ['C', 'D'] },
    ],
    { q1: 'B', q2: ['A'], q3: ['D', 'C'] },
  );
  assert.equal(mcq.total, 3);
  assert.equal(mcq.correct, 2, 'q2 少选一项即错；q3 乱序多选仍算全对');
  assert.ok(Math.abs(mcq.accuracy - 2 / 3) < 1e-12);
  assert.deepEqual(mcq.results.map((r) => r.correct), [true, false, true]);

  const unanswered = service.scoreMcq([{ id: 'q1', options, correct: ['B'] }], {});
  assert.equal(unanswered.correct, 0, '未作答计 0');
  assert.throws(() => service.scoreMcq([{ id: 'q1', options: ['A', 'B', 'C', 'D'], correct: ['A'] }], {}), RangeError);
  assert.throws(() => service.scoreMcq([{ id: 'q1', options, correct: ['A'] }], { q1: 'Z' }), RangeError);

  // ---- autoscoring 与人工评分一致性：以 Win=1 判定 success ----
  const agreement = service.compareAutoWithManual([
    { autoWinScore: 1, manualWinScore: 1 },
    { autoWinScore: 0, manualWinScore: 0 },
    { autoWinScore: 0.5, manualWinScore: 0.25 },
    { autoWinScore: 1, manualWinScore: 0.5 },
    { autoWinScore: 0.25, manualWinScore: 1 },
  ]);
  assert.equal(agreement.total, 5);
  assert.equal(agreement.agree, 3, '0.5 与 0.25 同为 failed，应计一致');
  assert.equal(agreement.agreementRate, 0.6);
  assert.equal(agreement.autoPosManualNeg, 1);
  assert.equal(agreement.autoNegManualPos, 1);

  // ---- 真实宿主 session 事件观测：插件应看到真实 turn/end ----
  const beforeObserved = service.events().filter((e) => e.kind === 'session/observed').length;
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  session.append('turn/start', { turn: 0 });
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });
  const observed = await waitFor(() =>
    service
      .events()
      .find(
        (e) =>
          e.kind === 'session/observed' &&
          e.payload.sessionId === session.id &&
          e.payload.type === 'turn/end',
      ),
  );
  assert.ok(observed, '插件应通过真实 session/event 观察到本次 session 的 turn/end');
  assert.ok(
    service.events().filter((e) => e.kind === 'session/observed').length > beforeObserved,
    '观测计数应随真实事件增长',
  );
  // 观测不能改写评估记录：仍应是 5 条、4 条失败
  assert.equal(service.summary().total, 5);
  assert.equal(service.feedback().failedCount, 4);
}

/** 真实 Agent 回合：确定性模型响应驱动，不发起外部模型请求。 */
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'evaluationFeedback');
  const service = requireService(ctx, assert);

  const prompt = '记录本轮评估任务并汇总未达成里程碑。';
  const result = await runTask({
    prompt,
    responses: ['本轮评估任务已记录，未达成里程碑已汇总。'],
    before(agent) {
      // 真实服务设定任务输入：Agent 运行前登记预定义里程碑
      service.registerTask('turn-task-1', ['preprocess', 'model', 'report']);
      service.registerTask('turn-task-2', ['read', 'write']);
      assert.equal(service.getTask('turn-task-1').length, 3);
      assert.ok(agent && agent.id, '真实 Agent 应带 session id');
    },
    after(agent, { requests, events }) {
      // 模型实际收到真实输入
      const text = (requests[0]?.messages ?? []).map(textOf).join('\n');
      assert.match(text, /记录本轮评估任务并汇总未达成里程碑/);
      assert.ok(requests.length >= 1, '真实回合应产生模型请求');
      assert.ok(events.some((e) => e.type === 'turn/end'), '应有完整真实回合');

      // 真实回合的 session 事件被插件服务观测到
      const observed = service
        .events()
        .filter((e) => e.kind === 'session/observed' && e.payload.sessionId === agent.id);
      assert.ok(
        observed.some((e) => e.payload.type === 'turn/end'),
        '插件应记录该真实会话的 turn/end 事件',
      );

      // 评估结果转为反馈信号：部分达成 -> failed + 未达成清单
      const partial = service.evaluate('turn-task-1', ['preprocess']);
      assert.equal(partial.winScore, 1 / 3);
      assert.equal(partial.status, 'failed');
      const complete = service.evaluate('turn-task-2', ['read', 'write']);
      assert.equal(complete.winScore, 1);
      assert.equal(complete.status, 'success');

      const summary = service.summary();
      assert.equal(summary.total, 2);
      assert.equal(summary.success, 1);
      assert.equal(summary.failed, 1);
      assert.equal(summary.successRate, 0.5);
      assert.ok(Math.abs(summary.meanWinScore - 2 / 3) < 1e-12, 'meanWinScore = (1/3+1)/2');

      const feedback = service.feedback();
      assert.equal(feedback.failedCount, 1);
      assert.equal(feedback.failed[0].taskId, 'turn-task-1');
      assert.deepEqual(feedback.failed[0].missing, ['model', 'report']);
    },
  });

  assert.ok(result.requests.length >= 1);
  assert.ok(result.events.some((e) => e.type === 'turn/end'));
}