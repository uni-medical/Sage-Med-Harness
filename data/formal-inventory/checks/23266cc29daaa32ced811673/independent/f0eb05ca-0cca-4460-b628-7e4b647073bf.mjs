// LOCKED: false
/**
 * 独立验收：PathLoop 判定器评价反馈机制（role = evaluationFeedback）。
 *
 * 只调用已安装插件在真实 DSH Profile 中提供的服务（ctx.pathloopJudgment）和真实宿主服务
 * （ctx.sessions.create / session.append / runTask 内的 ctx.agents.create），不导入生成测试，
 * 不构造假 ctx，不请求外部模型。所有阈值/权重用例的期望值均独立手算，见 review.json 用例表。
 *
 * 安装契约（生成插件 cordis.patch.yml）不给插件传 config，因此零配置下服务必须自备最小知识库；
 * 同时服务方法必须接受调用级 options.wiki / tauRoute / delta 覆盖，宿主才能按病例知识库版本路由。
 */

const SERVICE_KEY = 'pathloopJudgment';

// 受控知识库 A/B/C，用于独立验算 6/2/1 权重与同器官竞争规则。
const WIKI = [
  {
    id: 'A',
    name: 'alpha tumor',
    aliases: ['alpha neoplasm'],
    organ: 'breast',
    terms: ['desmoplasia', 'tubule formation'],
    differentials: ['B'],
  },
  {
    id: 'B',
    name: 'beta tumor',
    organ: 'breast',
    terms: ['single file'],
    differentials: ['A'],
  },
  {
    id: 'C',
    name: 'gamma sarcoma',
    organ: 'soft tissue',
    terms: ['pleomorphism'],
    differentials: [],
  },
];

// 受控知识库 X/Y，用于验算 Δ 边界（X = 6+2+2 = 10，Y = 2+6 = 8）。
const WIKI_DELTA = [
  {id: 'X', name: 'x lesion', organ: 'breast', terms: ['t1', 't2'], differentials: []},
  {
    id: 'Y',
    name: 'y lesion',
    organ: 'breast',
    terms: ['t1', 't2', 't3', 't4', 't5', 't6'],
    differentials: [],
  },
];

const D_STRONG = 'alpha tumor of the breast with desmoplasia'; // A: 6 名 + 2 器官 + 1 词 = 9
const D_TIE_SAME_ORGAN = 'alpha tumor and beta tumor of the breast'; // A=8, B=8 → 同器官竞争
const D_TIE_CROSS_ORGAN = 'alpha tumor of the breast and gamma sarcoma of soft tissue'; // A=8, C=8，B=2
const D_TAU = 'alpha tumor of the breast'; // A: 6 + 2 = 8（无词重叠）
const D_VAGUE = 'zzqx vrtq plmn'; // 全部 0 分
const D_DELTA = 'x lesion of the breast with t1 t2 t3 t4 t5 t6'; // X=10, Y=8，差 2

function scoreOf(verdict, id) {
  const entry = (Array.isArray(verdict && verdict.scores) ? verdict.scores : []).find(
    (s) => s && s.id === id,
  );
  return entry ? entry.score : undefined;
}

async function expectService(ctx, assert, entryId) {
  const svc = ctx[SERVICE_KEY];
  assert.ok(svc, `Entry ${entryId} 必须在真实宿主中提供 ctx.${SERVICE_KEY}`);
  for (const method of [
    'judge',
    'runLoop',
    'buildFeedback',
    'outcomeSignal',
    'creditAssignment',
    'stats',
    'sessionStats',
    'wikiSize',
  ]) {
    assert.equal(typeof svc[method], 'function', `评价服务必须提供 ${method}()`);
  }
  return svc;
}

export async function runtimeCheck(ctx, assert, helpers = {}) {
  const {entryId = 'unknown', role} = helpers;
  assert.equal(role, 'evaluationFeedback', `runtimeCheck 只接受 evaluationFeedback 角色，收到 ${role}`);
  const svc = await expectService(ctx, assert, entryId);

  // 1) 零配置可用性：安装契约不传 config，默认知识库必须能路由（旧失败点）
  assert.ok(svc.wikiSize() >= 2, `零配置安装时默认知识库应至少 2 张卡，实际 ${svc.wikiSize()}`);
  const defaultPass = await svc.judge('invasive ductal carcinoma of the breast with desmoplasia');
  assert.equal(
    defaultPass.verdict,
    'pass',
    `默认知识库对强匹配必须 pass（旧回执在此得到 revise）：${JSON.stringify(defaultPass)}`,
  );
  assert.ok(defaultPass.matched && defaultPass.matched.id, 'pass 裁决必须给出匹配卡');
  assert.ok(
    defaultPass.matched.score >= 8,
    `匹配分需含名称 6 + 器官 2，实际 ${defaultPass.matched.score}`,
  );
  const defaultRevise = await svc.judge(D_VAGUE);
  assert.equal(defaultRevise.verdict, 'revise', '无词法证据的草稿必须 revise');
  assert.ok(
    Array.isArray(defaultRevise.missing) && defaultRevise.missing.length > 0,
    'revise 裁决必须带缺失项',
  );

  // 2) 权重 6/2/1：受控知识库的分数必须与手算一致
  const strong = await svc.judge(D_STRONG, {wiki: WIKI});
  assert.equal(strong.verdict, 'pass');
  assert.equal(strong.matched.id, 'A');
  assert.equal(strong.matched.score, 9, `A = 名称6+器官2+desmoplasia1 = 9，实际 ${strong.matched.score}`);
  assert.equal(scoreOf(strong, 'B'), 2, `B = 器官2（无名称/词），实际 ${scoreOf(strong, 'B')}`);
  assert.equal(scoreOf(strong, 'C'), 0, `C = 0（跨器官且无共同词），实际 ${scoreOf(strong, 'C')}`);
  assert.ok(typeof strong.reason === 'string' && strong.reason.length > 0, `pass 裁决应带可读原因，实际 ${strong.reason}`);

  // 3) 同器官竞争者 Δ 内必须 revise；跨器官同分不阻断
  const sameOrgan = await svc.judge(D_TIE_SAME_ORGAN, {wiki: WIKI});
  assert.equal(sameOrgan.verdict, 'revise');
  assert.equal(scoreOf(sameOrgan, 'A'), 8);
  assert.equal(scoreOf(sameOrgan, 'B'), 8);
  assert.match(String(sameOrgan.reason), /competitor|竞争/i, `同器官竞争裁决原因应可读，实际 ${sameOrgan.reason}`);
  const crossOrgan = await svc.judge(D_TIE_CROSS_ORGAN, {wiki: WIKI});
  assert.equal(crossOrgan.verdict, 'pass', '同分但跨器官不构成竞争者，top 8 > τ=6 应 pass');
  assert.equal(scoreOf(crossOrgan, 'A'), 8);
  assert.equal(scoreOf(crossOrgan, 'C'), 8);

  // 4) τ 边界：严格大于；以及 Δ 边界：竞争者恰好落在 top-Δ 上仍须 revise
  const tauRevise = await svc.judge(D_TAU, {wiki: WIKI, tauRoute: 8});
  assert.equal(tauRevise.verdict, 'revise', 'top=8 且 τ=8 不满足严格大于');
  const tauPass = await svc.judge(D_TAU, {wiki: WIKI, tauRoute: 7});
  assert.equal(tauPass.verdict, 'pass', 'top=8 > τ=7 应 pass');
  const deltaTwo = await svc.judge(D_DELTA, {wiki: WIKI_DELTA, delta: 2});
  assert.equal(scoreOf(deltaTwo, 'X'), 10, `X = 名称6+器官2+t1,t2 = 10，实际 ${scoreOf(deltaTwo, 'X')}`);
  assert.equal(scoreOf(deltaTwo, 'Y'), 8, `Y = 器官2+t1..t6 = 8，实际 ${scoreOf(deltaTwo, 'Y')}`);
  assert.equal(deltaTwo.verdict, 'revise', 'X=10 与同器官 Y=8 相差恰为 Δ=2，须 revise');
  const deltaOne = await svc.judge(D_DELTA, {wiki: WIKI_DELTA, delta: 1});
  assert.equal(deltaOne.verdict, 'pass', 'Δ=1 时 Y=8 不在 top-Δ 内，应 pass');

  // 5) 注入裁决函数：拼接 原描述 + 匹配卡 + 鉴别卡，结构化 JSON 字段完整传递
  let seenPrompt = null;
  const modelVerdict = await svc.judge(D_STRONG, {
    wiki: WIKI,
    judge: async (prompt) => {
      seenPrompt = String(prompt);
      return {
        verdict: 'revise',
        supported: ['alpha tumor'],
        missing: ['tubule formation'],
        preferred: 'beta tumor',
        diff: ['B'],
        corrected: 'alpha tumor with tubule formation',
        citations: [{cardId: 'B', field: 'name', text: 'beta tumor'}],
      };
    },
  });
  assert.equal(typeof seenPrompt, 'string');
  assert.match(seenPrompt, /DRAFT DIAGNOSIS/);
  assert.match(seenPrompt, /MATCHED CARD/);
  assert.match(seenPrompt, /alpha tumor/);
  assert.match(seenPrompt, /DIFFERENTIAL CARDS/);
  assert.match(seenPrompt, /beta tumor/);
  assert.match(seenPrompt, /desmoplasia/);
  assert.equal(modelVerdict.verdict, 'revise');
  assert.deepEqual(modelVerdict.missing, ['tubule formation']);
  assert.equal(modelVerdict.preferred, 'beta tumor');
  assert.equal(modelVerdict.corrected, 'alpha tumor with tubule formation');
  assert.deepEqual(modelVerdict.supported, ['alpha tumor']);
  assert.equal(modelVerdict.citations[0].cardId, 'B');

  // 6) 反例：非法裁决/非法卡片不得静默通过
  await assert.rejects(
    svc.judge(D_STRONG, {wiki: WIKI, judge: async () => ({verdict: 'maybe'})}),
    /invalid|verdict/i,
  );
  await assert.rejects(svc.judge(D_STRONG, {wiki: [{id: 'broken'}]}), TypeError);
  await assert.rejects(
    svc.judge(D_STRONG, {wiki: [{id: 'dup', name: 'dup one'}, {id: 'dup', name: 'dup two'}]}),
  );

  // 7) 判定-执行闭环：revise 后把缺失项与首选诊断反馈给执行端并触发高倍再检查，直至 pass
  const feedbacks = [];
  const loop = await svc.runLoop(D_VAGUE, {
    wiki: WIKI,
    maxIterations: 2,
    reexamine: async (feedback) => {
      feedbacks.push(feedback);
      return D_STRONG;
    },
  });
  assert.equal(feedbacks.length, 1, '一次 revise 应只触发一次再检查');
  assert.equal(feedbacks[0].action, 'reexamine', `反馈动作应为 reexamine，实际 ${feedbacks[0].action}`);
  assert.ok(feedbacks[0].missing.length > 0, '反馈必须带缺失项');
  assert.ok(
    feedbacks[0].instruction.includes(String(feedbacks[0].missing[0])),
    `反馈指令应包含缺失项：${feedbacks[0].instruction}`,
  );
  assert.match(feedbacks[0].instruction, /20\s*[x×]/i, `反馈应要求 20x 再检查：${feedbacks[0].instruction}`);
  assert.equal(loop.iterations, 1);
  assert.equal(loop.verdict.verdict, 'pass');
  assert.equal(loop.verdict.matched.id, 'A');
  assert.equal(loop.exhausted, false);
  assert.equal(loop.trace.length, 2, 'trace 必须记录初判与再审');

  // 8) 上限 L：一直 revise 时在 L 处停止
  const exhausted = await svc.runLoop(D_VAGUE, {
    wiki: WIKI,
    maxIterations: 2,
    reexamine: async () => D_VAGUE,
  });
  assert.equal(exhausted.iterations, 2, '达到 L=2 后必须停止');
  assert.equal(exhausted.verdict.verdict, 'revise');
  assert.equal(exhausted.exhausted, true);
  await assert.rejects(svc.runLoop(D_VAGUE, {wiki: WIKI, maxIterations: -1}), /maxIterations/i);

  // 9) 结果信号与信用分配（独立验算：0.8 - 0.3 = 0.5）
  const embed = (text) => (text.includes('alpha') ? [1, 0] : [0, 1]);
  assert.equal(svc.outcomeSignal('alpha tumor', 'alpha lesion', embed), 1);
  assert.equal(svc.outcomeSignal('alpha tumor', 'beta tumor', embed), 0);
  assert.throws(() => svc.outcomeSignal('alpha', 'beta', null), TypeError);
  const credit = svc.creditAssignment([
    {memoryId: 'm1', retrieved: true, outcome: 1},
    {memoryId: 'm1', retrieved: true, outcome: 0.8},
    {memoryId: 'm1', retrieved: true, outcome: 0.6},
    {memoryId: 'm1', retrieved: false, outcome: 0.2},
    {memoryId: 'm1', retrieved: false, outcome: 0.4},
    {memoryId: 'm2', retrieved: true, outcome: 0.5},
    {memoryId: 'm2', retrieved: false, outcome: 0.5},
  ]);
  assert.equal(credit.length, 2);
  assert.ok(Math.abs(credit[0].advantage - 0.5) < 1e-9, `m1 优势应为 0.8-0.3=0.5，实际 ${credit[0].advantage}`);
  assert.equal(credit[0].retrievedCount, 3);
  assert.equal(credit[0].notRetrievedCount, 2);
  assert.equal(credit[1].advantage, 0);

  // 10) 真实会话观察：插件通过宿主真实 session 事件计数（不使用手工构造的 event）
  const before = svc.stats().totalEvents;
  const session = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}});
  assert.ok(session, '真实宿主必须创建会话');
  const sessionId = String(session.id ?? session.sessionId ?? '');
  assert.ok(sessionId, '真实会话必须有 id');
  session.append('step/start', {turn: 0, step: 0});
  session.append('step/end', {turn: 0, step: 0});
  const sessionStats = svc.sessionStats(sessionId);
  assert.ok(sessionStats, `插件必须观察到真实会话 ${sessionId} 的事件`);
  assert.equal(sessionStats.events, 2, `该会话正好 2 个事件，实际 ${sessionStats.events}`);
  const after = svc.stats().totalEvents;
  assert.ok(after - before >= 2, `总事件计数必须至少 +2，实际 ${after - before}`);
  assert.equal(svc.sessionStats('pathloop-missing-session'), null);

  return {
    entryId,
    role,
    observedEvents: after,
    defaultWikiSize: svc.wikiSize(),
    verdicts: svc.stats().verdicts,
  };
}

/**
 * 集成阶段：在全新真实 DSH Profile 中完成一个真实 Agent 回合。
 * 机制产物（wiki 反馈指令）必须进入该回合的模型上下文，插件必须观察到该真实会话事件。
 */
export async function integrationCheck(ctx, assert, helpers = {}) {
  const {entryId = 'unknown', role, runTask} = helpers;
  assert.equal(role, 'evaluationFeedback', `integrationCheck 只接受 evaluationFeedback 角色，收到 ${role}`);
  assert.equal(typeof runTask, 'function', '集成阶段需要 runTask');
  const svc = await expectService(ctx, assert, entryId);
  const baseline = svc.stats().totalEvents;
  const finalDraft = 'alpha tumor of the breast with tubule formation'; // A: 6+2+1 = 9 → pass
  let feedback = null;
  let exhaustedSeen = null;

  const result = await runTask({
    prompt: '根据判定反馈完成最终诊断并给出结论。',
    responses: [finalDraft, finalDraft],
    before: async (agent) => {
      // 真实服务产生反馈：初判 revise → 反馈缺失项与首选诊断 → 一次再检查 → pass
      const loop = await svc.runLoop(D_VAGUE, {
        wiki: WIKI,
        maxIterations: 2,
        reexamine: async (fb) => {
          feedback = fb;
          return D_STRONG;
        },
      });
      assert.equal(loop.iterations, 1);
      assert.equal(loop.verdict.verdict, 'pass');
      assert.equal(loop.verdict.matched.id, 'A');
      assert.equal(feedback.action, 'reexamine');
      assert.match(feedback.instruction, /20\s*[x×]/i);
      // 把机制反馈作为真实用户输入交给执行端，后续模型请求必须能读到它
      agent.followup({
        id: 'pathloop-feedback-' + globalThis.crypto.randomUUID(),
        role: 'user',
        content: [{type: 'text', text: 'JUDGMENT FEEDBACK: ' + feedback.instruction}],
        source: {kind: 'user'},
      });
    },
    after: async (agent, {requests, events}) => {
      assert.ok(requests.length > 0, '真实回合必须有模型请求');
      const contextText = requests.map((r) => JSON.stringify(r.messages)).join('\n');
      assert.ok(
        contextText.includes(feedback.instruction),
        '机制生成的 wiki 反馈指令必须进入真实模型上下文',
      );
      // 插件对本次真实任务的会话观察（不是手工事件）
      const statsForTask = svc.sessionStats(agent.id);
      assert.ok(statsForTask, `插件必须观察到真实任务会话 ${agent.id}`);
      assert.ok(events.length >= 2, `真实回合应产生事件，实际 ${events.length}`);
      assert.ok(
        statsForTask.events >= events.length,
        `插件观察到的事件数 ${statsForTask.events} 应不少于捕获到的 ${events.length}`,
      );
      assert.ok(svc.stats().totalEvents > baseline, '真实回合期间总事件计数必须增长');
      // 用模型自己的产物做判定：A = 6+2+1 = 9 → pass
      const verdict = await svc.judge(finalDraft, {wiki: WIKI});
      assert.equal(verdict.verdict, 'pass');
      assert.equal(verdict.matched.id, 'A');
      assert.equal(verdict.matched.score, 9);
      // 同一任务内上限 L 生效
      exhaustedSeen = await svc.runLoop(D_VAGUE, {
        wiki: WIKI,
        maxIterations: 1,
        reexamine: async () => D_VAGUE,
      });
      assert.equal(exhaustedSeen.iterations, 1);
      assert.equal(exhaustedSeen.exhausted, true);
      assert.equal(exhaustedSeen.verdict.verdict, 'revise');
    },
  });

  assert.ok(result.requests.length > 0 && result.events.length > 0);
  return {
    entryId,
    role,
    requests: result.requests.length,
    events: result.events.length,
    observedEvents: svc.stats().totalEvents,
    exhausted: exhaustedSeen && exhaustedSeen.exhausted,
  };
}