// LOCKED: false
/**
 * 独立准入检查：TUNE evaluationFeedback 机制。
 *
 * 论文依据（arXiv:2611.25840v1）：
 *  - §4.2 Evidence Presenter：固定 mask、枚举接口库 K，按“证据条件答案是否正确”的
 *    结果效用学习呈现选择；本 Entry 只产出确定性的按接口效用监督表。
 *  - §4.3 Answer Critic：a0（无工具）与 a1（证据条件）不一致且恰有一个正确才是
 *    decisive pair；Critic 只在两个已完成候选间选择；非决定性对不得混入指标。
 *  - §5.1 / Fig.3：相对同一无工具基线统计 corrections（错→对）与 harmful flips
 *    （对→错），并同时报告聚合准确率，暴露信息–偏差权衡。
 *
 * 控制流判断：该 Entry 不决定下一次模型/工具调用，也不替换 ReAct；它是宿主可读的
 * 评价服务 + session/event 观察者，因此按“扩展”验收：真实宿主服务输出必须随显式
 * 记录变化而确定性变化，真实 Agent 回合的 session 事件必须被观察，且服务产出的
 * 监督反馈必须能进入下一次真实模型请求。
 *
 * 两个阶段都只调用传入 ctx 的真实宿主服务/真实 Agent，不导入插件源码，不构造 fake ctx。
 */

const SERVICE = 'tuneEvidenceFeedback';

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** 只读取单个模型请求 messages[].content 中的文本块，不递归收集对象字符串。 */
function requestText(request) {
  const parts = [];
  for (const message of request?.messages ?? []) parts.push(textOfContent(message?.content));
  return parts.join('\n');
}

/** 真实事件结构：assistant/message 的正文在 event.data.message.content。 */
function assistantText(events) {
  const parts = [];
  for (const event of events) {
    if (event?.type !== 'assistant/message') continue;
    parts.push(textOfContent(event?.data?.message?.content));
  }
  return parts.join('\n');
}

function rowOf(table, interfaceName) {
  return table.find((row) => row.interfaceName === interfaceName);
}

function requireService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', `真实宿主未提供评价服务 ${SERVICE}`);
  for (const method of [
    'recordRollout',
    'recordPair',
    'recordCriticSelection',
    'interfaceUtility',
    'decisivePairs',
    'criticScore',
    'tradeoff',
    'snapshot',
    'reset',
  ]) {
    assert.equal(typeof service[method], 'function', `评价服务缺少方法 ${method}`);
  }
  return service;
}

/** 阶段一：在已安装 Profile 中直接调用真实评价服务，手算核对三类指标与边界。 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback', '角色应为 evaluationFeedback');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '需要当前 Entry ID');
  const service = requireService(ctx, assert);

  // -------------------------------------------------------------------------
  // 1) 呈现效用：接口库全量枚举、按接口正确率、最优接口、库外接口与并列规则。
  // -------------------------------------------------------------------------
  service.reset();
  const emptyUtility = service.interfaceUtility();
  assert.equal(emptyUtility.table.length, 12, '呈现效用应枚举接口库 K 的全部 12 个渲染');
  assert.equal(emptyUtility.bestInterface, null, '无记录时不应伪造最优接口');
  assert.equal(emptyUtility.bestAccuracy, null);
  assert.equal(emptyUtility.totalAttempts, 0);

  const rollouts = [
    { questionId: 'u-q1', interfaceName: 'overlay', evidenceCorrect: true },
    { questionId: 'u-q2', interfaceName: 'overlay', evidenceCorrect: false },
    { questionId: 'u-q1', interfaceName: 'caliper', evidenceCorrect: true },
    { questionId: 'u-q2', interfaceName: 'caliper', evidenceCorrect: true },
    { questionId: 'u-q3', interfaceName: 'caliper', evidenceCorrect: true },
    { questionId: 'u-q1', interfaceName: 'crop', evidenceCorrect: false },
    { questionId: 'u-q2', interfaceName: 'crop', evidenceCorrect: false },
    { questionId: 'u-q3', interfaceName: 'crop', evidenceCorrect: true },
    { questionId: 'u-q1', interfaceName: 'not_in_library', evidenceCorrect: true },
  ];
  for (const rollout of rollouts) service.recordRollout(rollout);
  const utility = service.interfaceUtility();

  // 手算：overlay 1/2=0.5，caliper 3/3=1，crop 1/3；库外接口被忽略，总计 8。
  assert.equal(utility.table.length, 12);
  const overlay = rowOf(utility.table, 'overlay');
  assert.equal(overlay.attempts, 2);
  assert.equal(overlay.correct, 1);
  assert.equal(overlay.accuracy, 0.5);
  const caliper = rowOf(utility.table, 'caliper');
  assert.equal(caliper.attempts, 3);
  assert.equal(caliper.correct, 3);
  assert.equal(caliper.accuracy, 1);
  const crop = rowOf(utility.table, 'crop');
  assert.equal(crop.attempts, 3);
  assert.equal(crop.correct, 1);
  assert.equal(crop.accuracy, 1 / 3);
  assert.equal(rowOf(utility.table, 'not_in_library'), undefined, '库外接口不得进入效用表');
  const unused = rowOf(utility.table, 'bbox');
  assert.equal(unused.attempts, 0, '未渲染接口必须保留在枚举表中');
  assert.equal(unused.accuracy, null, '无尝试接口的正确率应为 null');
  assert.equal(utility.bestInterface, 'caliper');
  assert.equal(utility.bestAccuracy, 1);
  assert.equal(utility.totalAttempts, 8);

  // 并列规则：outline(库序 1) 与 mask_only(库序 11) 都是 1.0，必须按库序取 outline。
  service.recordRollout({ questionId: 'u-q4', interfaceName: 'outline', evidenceCorrect: true });
  service.recordRollout({ questionId: 'u-q5', interfaceName: 'mask_only', evidenceCorrect: true });
  const tied = service.interfaceUtility();
  assert.equal(tied.bestInterface, 'outline', '并列最优必须由接口库顺序确定');
  assert.equal(tied.bestAccuracy, 1);
  assert.equal(tied.totalAttempts, 10);

  // -------------------------------------------------------------------------
  // 2) 决定性对筛选与 Critic 选择准确率；非决定性/完全相同对单独计数。
  // -------------------------------------------------------------------------
  service.reset();
  service.recordPair({
    questionId: 'dp-1',
    noToolAnswer: 'benign',
    evidenceAnswer: 'malignant',
    noToolCorrect: true,
    evidenceCorrect: false,
  });
  service.recordPair({
    questionId: 'dp-2',
    noToolAnswer: 'yes',
    evidenceAnswer: 'no',
    noToolCorrect: false,
    evidenceCorrect: true,
  });
  service.recordPair({
    questionId: 'dp-3',
    noToolAnswer: 'benign',
    evidenceAnswer: 'malignant',
    noToolCorrect: true,
    evidenceCorrect: true,
  });
  service.recordPair({
    questionId: 'dp-4',
    noToolAnswer: 'benign',
    evidenceAnswer: 'benign',
    noToolCorrect: false,
    evidenceCorrect: false,
  });
  service.recordPair({
    questionId: 'dp-5',
    noToolAnswer: 'a',
    evidenceAnswer: 'b',
    noToolCorrect: false,
    evidenceCorrect: false,
  });
  service.recordPair({
    questionId: 'dp-7',
    noToolAnswer: 'a',
    evidenceAnswer: 'b',
    noToolCorrect: true,
    evidenceCorrect: false,
  });

  const classified = service.decisivePairs();
  assert.equal(classified.decisive.length, 3, '仅 a0≠a1 且恰有一个正确的对是决定性的');
  assert.equal(classified.nonDecisive, 2, '两者皆对/皆错的不同答案对必须单独计数');
  assert.equal(classified.identical, 1, '相同答案对必须单独计数');
  assert.deepEqual(
    classified.decisive.map((pair) => pair.questionId),
    ['dp-1', 'dp-2', 'dp-7'],
  );
  for (const pair of classified.decisive) {
    assert.notEqual(pair.noToolCorrect, pair.evidenceCorrect, '决定性对必须恰有一个正确');
    assert.equal(pair.decisive, true);
  }

  service.recordCriticSelection('dp-1', 'no-tool');
  service.recordCriticSelection('dp-2', 'evidence');
  // dp-7 尚未选择：Critic 指标必须拒绝不完整的选择记录，而不是静默忽略。
  assert.throws(() => service.criticScore(), '缺少决定性对选择时应拒绝计分');
  service.recordCriticSelection('dp-7', 'evidence');
  const critic = service.criticScore();
  // 手算：dp-1 选对，dp-2 选对，dp-7 选错（证据分支错误）→ 2/3。
  assert.equal(critic.total, 3);
  assert.equal(critic.correct, 2);
  assert.equal(critic.accuracy, 2 / 3);
  assert.equal(critic.evidenceSelectionRate, 2 / 3);

  // -------------------------------------------------------------------------
  // 3) 相对同一无工具基线的修正率/有害翻转率与两分支聚合准确率。
  // -------------------------------------------------------------------------
  service.reset();
  for (const pair of [
    { questionId: 't-1', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: false, evidenceCorrect: true },
    { questionId: 't-2', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: false, evidenceCorrect: true },
    { questionId: 't-3', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: true, evidenceCorrect: false },
    { questionId: 't-4', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: true, evidenceCorrect: true },
    { questionId: 't-5', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: false, evidenceCorrect: false },
    { questionId: 't-6', noToolAnswer: 'a', evidenceAnswer: 'a', noToolCorrect: true, evidenceCorrect: true },
  ]) {
    service.recordPair(pair);
  }
  const tradeoff = service.tradeoff();
  // 手算：6 题，修正 2，有害翻转 1，无工具正确 3，证据正确 4。
  assert.equal(tradeoff.total, 6);
  assert.equal(tradeoff.corrections, 2);
  assert.equal(tradeoff.harmfulFlips, 1);
  assert.equal(tradeoff.correctionRate, 2 / 6);
  assert.equal(tradeoff.harmfulFlipRate, 1 / 6);
  assert.equal(tradeoff.noToolAccuracy, 3 / 6);
  assert.equal(tradeoff.evidenceAccuracy, 4 / 6);

  // -------------------------------------------------------------------------
  // 4) 反例/边界：非法记录必须拒绝且不得改变状态；空库指标为 null。
  // -------------------------------------------------------------------------
  service.reset();
  assert.throws(
    () => service.recordRollout({ questionId: 'bad-1', interfaceName: 'overlay' }),
    TypeError,
    '缺少 evidenceCorrect 必须拒绝',
  );
  assert.equal(service.snapshot().rolloutCount, 0, '非法 rollout 不得进入记录');
  assert.throws(
    () => service.recordCriticSelection('bad-1', 'maybe'),
    TypeError,
    '非法 Critic 选择必须拒绝',
  );
  assert.equal(service.snapshot().selectionCount, 0);
  assert.throws(
    () =>
      service.recordPair({
        questionId: 'bad-1',
        noToolAnswer: 'a',
        evidenceAnswer: '',
        noToolCorrect: true,
        evidenceCorrect: false,
      }),
    TypeError,
    '空答案必须拒绝',
  );
  assert.equal(service.snapshot().pairCount, 0);
  assert.equal(service.tradeoff().total, 0);
  assert.equal(service.tradeoff().correctionRate, null);
  assert.equal(service.criticScore().accuracy, null);
  assert.equal(service.interfaceUtility().bestInterface, null);

  service.reset();
  assert.equal(service.snapshot().eventCount, 0, 'reset 必须清空观察记录');
}

/** 阶段二：另一全新 Profile 中完成真实 Agent 回合，验证事件观察与反馈闭环。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback');
  assert.ok(typeof entryId === 'string' && entryId.length > 0);
  const service = requireService(ctx, assert);

  const gold = 'B';
  const taskPrompt = [
    '医学 VQA 双分支评价任务（确定性检查，不涉及真实患者数据）。',
    '场景：乳腺超声显示一个低回声病灶。问题：该病灶最可能是良性还是恶性？选项 A=benign，B=malignant。',
    `已知标准答案：${gold}。`,
    '请按以下格式输出，不要输出其他内容：',
    'NO_TOOL: <A|B>（只看原图的无工具答案）',
    'EVIDENCE: <A|B>（看到分割证据视图后的答案）',
    'RENDER <interface>: <right|wrong>（该接口下证据条件答案是否正确；interface 取 overlay, outline, outline_cyan, contour_fill, bbox, circle, crosshair, arrow, caliper, crop, inset, mask_only）',
    'CRITIC: <A|B>（比较两个候选后最终选择的答案）',
  ].join('\n');
  // 手算的确定性答案：无工具 A（错），证据 B（对），Critic 选择证据分支。
  const renderLines = [
    'RENDER overlay: wrong',
    'RENDER outline: right',
    'RENDER outline_cyan: wrong',
    'RENDER contour_fill: right',
    'RENDER bbox: wrong',
    'RENDER circle: right',
    'RENDER crosshair: wrong',
    'RENDER arrow: right',
    'RENDER caliper: right',
    'RENDER crop: wrong',
    'RENDER inset: right',
    'RENDER mask_only: right',
  ];
  const response = ['NO_TOOL: A', 'EVIDENCE: B', ...renderLines, 'CRITIC: B'].join('\n');

  let eventsObservedAfterFirstTurn = 0;
  const first = await runTask({
    prompt: taskPrompt,
    responses: [response],
    before(agent) {
      service.reset();
      assert.equal(service.snapshot().eventCount, 0);
      assert.ok(agent && typeof agent.id === 'string' && agent.id, '需要真实 Agent 会话');
    },
    after(agent, { requests, events }) {
      assert.ok(requests.length >= 1, '真实任务必须产生模型请求');
      assert.ok(
        requestText(requests[0]).includes('医学 VQA 双分支评价任务'),
        '任务提示必须进入真实模型请求',
      );
      const text = assistantText(events);
      assert.match(text, /NO_TOOL:\s*A/, '无工具分支答案必须持久化在 assistant/message 事件中');
      assert.match(text, /EVIDENCE:\s*B/, '证据条件分支答案必须持久化在 assistant/message 事件中');

      const snapshot = service.snapshot();
      eventsObservedAfterFirstTurn = snapshot.eventCount;
      assert.ok(
        eventsObservedAfterFirstTurn >= events.length,
        `session/event 观察者必须累积真实回合事件：observed=${eventsObservedAfterFirstTurn} events=${events.length}`,
      );

      const noToolAnswer = /NO_TOOL:\s*([AB])/.exec(text)?.[1];
      const evidenceAnswer = /EVIDENCE:\s*([AB])/.exec(text)?.[1];
      const criticAnswer = /CRITIC:\s*([AB])/.exec(text)?.[1];
      assert.equal(noToolAnswer, 'A');
      assert.equal(evidenceAnswer, 'B');
      assert.equal(criticAnswer, 'B');
      const noToolCorrect = noToolAnswer === gold;
      const evidenceCorrect = evidenceAnswer === gold;
      assert.equal(noToolCorrect, false);
      assert.equal(evidenceCorrect, true);

      const renders = new Map();
      for (const match of text.matchAll(/RENDER\s+([a-z_]+):\s*(right|wrong)/g)) {
        renders.set(match[1], match[2] === 'right');
      }
      assert.equal(renders.size, 12, '必须解析全部 12 个接口的结果');

      const questionId = 'task-q1';
      service.recordPair({
        questionId,
        noToolAnswer,
        evidenceAnswer,
        noToolCorrect,
        evidenceCorrect,
      });
      for (const [interfaceName, correct] of renders) {
        service.recordRollout({ questionId, interfaceName, evidenceCorrect: correct });
      }
      service.recordCriticSelection(questionId, criticAnswer === evidenceAnswer ? 'evidence' : 'no-tool');

      // 真实回合答案 → 确定性评价：决定对、Critic、权衡与呈现效用都必须手算一致。
      const decisive = service.decisivePairs();
      assert.equal(decisive.decisive.length, 1);
      assert.equal(decisive.nonDecisive, 0);
      assert.equal(decisive.identical, 0);

      const tradeoff = service.tradeoff();
      assert.equal(tradeoff.total, 1);
      assert.equal(tradeoff.corrections, 1);
      assert.equal(tradeoff.harmfulFlips, 0);
      assert.equal(tradeoff.correctionRate, 1);
      assert.equal(tradeoff.harmfulFlipRate, 0);
      assert.equal(tradeoff.noToolAccuracy, 0);
      assert.equal(tradeoff.evidenceAccuracy, 1);

      const critic = service.criticScore();
      assert.equal(critic.total, 1);
      assert.equal(critic.correct, 1);
      assert.equal(critic.accuracy, 1);

      const utility = service.interfaceUtility();
      assert.equal(utility.table.length, 12);
      assert.equal(utility.totalAttempts, 12);
      assert.equal(utility.bestInterface, 'outline', '7 个正确接口中按库序应选 outline');
      assert.equal(utility.bestAccuracy, 1);
      assert.equal(rowOf(utility.table, 'overlay').accuracy, 0);
      assert.equal(rowOf(utility.table, 'crop').accuracy, 0);
      assert.equal(rowOf(utility.table, 'caliper').accuracy, 1);
      assert.equal(
        utility.table.filter((row) => row.accuracy === 1).length,
        7,
        '手算：outline/contour_fill/circle/arrow/caliper/inset/mask_only 共 7 个正确接口',
      );
    },
  });
  assert.ok(first.events.some((event) => event.type === 'turn/end'));

  // 服务监督结果 → 下一次真实任务上下文：反馈必须由真实服务产出并真正进入模型请求。
  const utility = service.interfaceUtility();
  const critic = service.criticScore();
  const tradeoff = service.tradeoff();
  const feedback = JSON.stringify({
    bestInterface: utility.bestInterface,
    bestAccuracy: utility.bestAccuracy,
    criticAccuracy: critic.accuracy,
    correctionRate: tradeoff.correctionRate,
    harmfulFlipRate: tradeoff.harmfulFlipRate,
  });
  let eventCountBeforeSecondTurn = 0;

  const second = await runTask({
    prompt: `评价服务返回的监督结果如下：\n${feedback}\n请依据该反馈确认下一轮证据条件答案采用的呈现接口，只回复接口名。`,
    responses: ['outline'],
    before(agent) {
      const snapshot = service.snapshot();
      assert.equal(snapshot.rolloutCount, 12, '评价记录必须跨真实会话保留');
      assert.equal(snapshot.pairCount, 1);
      assert.equal(snapshot.selectionCount, 1);
      assert.equal(service.interfaceUtility().bestInterface, 'outline');
      assert.equal(service.criticScore().accuracy, critic.accuracy);
      eventCountBeforeSecondTurn = snapshot.eventCount;
      assert.ok(agent && typeof agent.id === 'string' && agent.id);
    },
    after(agent, { requests, events }) {
      assert.ok(requests.length >= 1);
      const visible = requestText(requests[0]);
      assert.ok(visible.includes(feedback), '服务产出的监督反馈必须进入真实模型请求正文');
      assert.match(visible, /"bestInterface":"outline"/);
      assert.match(visible, /"criticAccuracy":1/);
      assert.match(visible, /"correctionRate":1/);
      assert.equal(assistantText(events).trim(), 'outline', '真实 Agent 回合必须使用该反馈作答');
      assert.ok(
        service.snapshot().eventCount > eventCountBeforeSecondTurn,
        'session/event 观察者必须在第二个真实回合继续累积事件',
      );
    },
  });
  assert.ok(second.events.some((event) => event.type === 'turn/end'));
  // 反馈消费后评价状态保持确定性，不被真实回合隐式改写。
  assert.equal(service.interfaceUtility().bestInterface, 'outline');
  assert.equal(service.criticScore().total, 1);

  service.reset();
  return { ok: true, entryId };
}