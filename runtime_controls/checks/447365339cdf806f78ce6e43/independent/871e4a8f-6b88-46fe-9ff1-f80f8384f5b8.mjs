// LOCKED: false
/**
 * 独立验收：Co-Scientist Supervisor 编排扩展（entry role = orchestration）。
 *
 * 接入选择（供修复者读取）：本 Entry 声明的是“编排扩展服务 + prompt 段”，不声明替换
 * AgentFactory / agent-loop。因此验收绑定两条真实接入契约：
 *   1. 唯一前缀服务 `coScientistSupervisor` 经 ctx.provide 发布，并保留原生 Agent 循环；
 *   2. 通过 ctx.systemPrompt.section 注入的调度状态，真实出现在 Agent 回合的模型请求正文里。
 * 不要求实现 SDK Agent 工厂，也不沿用旧实现的私有接口（ctx.coScientistSupervisor、伪 ctx 等）。
 *
 * 机制断言（论文 Methods：Supervisor 统计汇总 → 加权采样分配 → 终止判定 → 快照恢复；
 * worker 角色注册与队列）：全部通过真实注册服务驱动，数值与方向独立验算，并保留反例。
 */

const SERVICE = 'coScientistSupervisor';
const SECTION = 'co-scientist-supervisor-state';
const ROLES = ['generation', 'reflection', 'ranking', 'evolution', 'proximity', 'meta-review'];
const MARKER = '[co-scientist-supervisor]';

/** 只读取 messages[].content 中的文本块，不递归收集整个对象字符串。 */
function textBlocks(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
    } else if (block && typeof block === 'object' && typeof block.text === 'string') {
      if (block.type === 'text' || block.type === undefined) parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.map(textBlocks).join('\n');
}

function countOccurrences(body, needle) {
  let total = 0;
  let at = 0;
  for (;;) {
    const found = body.indexOf(needle, at);
    if (found === -1) return total;
    total += 1;
    at = found + needle.length;
  }
}

function parseWeights(summary, assert) {
  const matched = /weights=\{([^}]*)\}/.exec(String(summary));
  assert.ok(matched, `supervisor summary must expose allocated weights, got: ${String(summary)}`);
  const out = {};
  for (const pair of matched[1].split(',')) {
    const [role, raw] = pair.split(':');
    out[role] = Number(raw);
  }
  for (const role of ROLES) assert.ok(Number.isFinite(out[role]), `weight for ${role} must be reported`);
  return out;
}

function parseNumber(summary, key, assert) {
  const matched = new RegExp(`${key}=(\\d+)`).exec(String(summary));
  assert.ok(matched, `supervisor summary must expose ${key}, got: ${String(summary)}`);
  return Number(matched[1]);
}

function parseRounds(summary, assert) {
  const matched = /rounds=(\d+)\/(\d+)/.exec(String(summary));
  assert.ok(matched, `supervisor summary must expose rounds=N/M, got: ${String(summary)}`);
  return { rounds: Number(matched[1]), maxRounds: Number(matched[2]) };
}

/** 以确定性 u 网格采样，统计各 worker 角色被分配的次数（独立于 summary 打印值）。 */
function sampleShares(svc, assert, n = 1000) {
  const counts = {};
  for (const role of ROLES) counts[role] = 0;
  for (let i = 0; i < n; i += 1) {
    const role = svc.nextRole(i / n);
    assert.ok(ROLES.includes(role), `nextRole must return a declared worker role, got ${String(role)}`);
    counts[role] += 1;
  }
  return counts;
}

function shareOf(counts, role, n = 1000) {
  return counts[role] / n;
}

function expectThrow(fn, ctorName, label, assert) {
  let threw = false;
  let error = null;
  try {
    fn();
  } catch (caught) {
    threw = true;
    error = caught;
  }
  assert.ok(threw, `${label} must throw`);
  if (ctorName) {
    assert.equal(error && error.constructor && error.constructor.name, ctorName, `${label} must throw ${ctorName}, got ${error && error.name}`);
  }
}

function findSection(assembled, assert) {
  const sections = assembled && Array.isArray(assembled.sections) ? assembled.sections : [];
  const section = sections.find((item) => item && item.name === SECTION);
  assert.ok(
    section,
    `systemPrompt section ${SECTION} must be registered in real assembly; saw: ${sections.map((item) => item && item.name).join(',') || '(none)'}`,
  );
  assert.equal(typeof section.text, 'string', `${SECTION} must contribute text to prompt assembly`);
  return section;
}

/** 真实运行时：注册服务、统计汇总、加权采样、终止判定、快照恢复与反例。 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', `entry ${entryId} must run as an orchestration extension`);

  // ---------- 阶段 1：唯一前缀服务 + 保留原生 Agent 循环 ----------
  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc === 'object', `${SERVICE} must be registered via ctx.provide`);
  assert.equal(typeof svc.recordHypothesis, 'function', 'supervisor must expose statistics recording');
  assert.equal(typeof svc.nextRole, 'function', 'supervisor must expose weighted sampling');
  assert.equal(typeof svc.snapshot, 'function', 'supervisor must expose state snapshots');
  assert.equal(typeof svc.restore, 'function', 'supervisor must expose failure recovery');
  assert.ok(Array.isArray(svc.roles), 'supervisor must declare the worker roles');

  let generic = null;
  try {
    generic = ctx.reflect.get('supervisor');
  } catch {
    generic = null;
  }
  assert.ok(generic !== svc, 'service must carry the unique coScientist prefix, not a generic `supervisor` name');

  if (ctx.agents && typeof ctx.agents === 'object') {
    assert.equal(typeof ctx.agents.create, 'function', 'extension must retain the native agents.create factory');
  }

  // ---------- 阶段 2：真实 prompt 组装承载实时调度状态 ----------
  const firstAssembly = await ctx.systemPrompt.assemble({});
  const firstSection = findSection(firstAssembly, assert);
  const summaryAtAssembly = svc.summary();
  assert.ok(firstSection.text.includes(summaryAtAssembly), 'prompt section text must be the live supervisor summary');
  assert.ok(firstSection.text.includes(MARKER), 'prompt section must be identifiable as supervisor state');
  const assembledBody = [
    ...(Array.isArray(firstAssembly.sections) ? firstAssembly.sections : []),
    ...(Array.isArray(firstAssembly.contexts) ? firstAssembly.contexts : []),
  ]
    .map((item) => (item && typeof item.text === 'string' ? item.text : ''))
    .join('\n');
  assert.equal(countOccurrences(assembledBody, MARKER), 1, 'supervisor state must be injected exactly once into assembled prompt');

  // ---------- 阶段 3：统计计数（已生成 / 待评审 / 各策略有效性） ----------
  const base = svc.getStats();
  const pendingBase = Number.isInteger(base.hypothesesPendingReview) ? base.hypothesesPendingReview : 0;
  const strategyBase = base.strategyEffectiveness && typeof base.strategyEffectiveness === 'object' ? base.strategyEffectiveness : {};
  svc.recordHypothesis('literature');
  svc.recordHypothesis('debate');
  svc.recordHypothesis('literature');
  svc.recordReview();
  const afterRecord = svc.getStats();
  assert.equal(afterRecord.hypothesesGenerated, base.hypothesesGenerated + 3, 'generated count must increase by exactly 3');
  assert.equal(afterRecord.hypothesesPendingReview, pendingBase + 3 - 1, 'review must clear exactly one pending hypothesis');
  const strategies = afterRecord.strategyEffectiveness || {};
  assert.equal((strategies.literature || 0) - (strategyBase.literature || 0), 2, 'literature strategy effectiveness must count 2');
  assert.equal((strategies.debate || 0) - (strategyBase.debate || 0), 1, 'debate strategy effectiveness must count 1');

  const secondAssembly = await ctx.systemPrompt.assemble({});
  const secondSection = findSection(secondAssembly, assert);
  assert.ok(secondSection.text.includes(`generated=${afterRecord.hypothesesGenerated}`), 'assembled prompt must show the updated generated count');
  assert.ok(secondSection.text !== firstSection.text, 'assembled prompt must change when supervisor statistics change');

  // ---------- 阶段 4：锦标赛 Elo 更新（独立验算，零和） ----------
  const tag = Math.random().toString(36).slice(2, 8);
  const winner = `probe-${tag}-a`;
  const loser = `probe-${tag}-b`;
  const ratingsBefore = svc.getRatings();
  assert.ok(ratingsBefore[winner] === undefined, 'probe hypothesis ids must start unrated');
  assert.ok(ratingsBefore[loser] === undefined, 'probe hypothesis ids must start unrated');
  svc.recordMatch(winner, loser);
  const ratingsAfter = svc.getRatings();
  // 独立验算：1200 对 1200，K=32，胜者 1200+32*(1-0.5)=1216，负者 1184。
  assert.equal(ratingsAfter[winner], 1216, 'winner Elo must be 1216');
  assert.equal(ratingsAfter[loser], 1184, 'loser Elo must be 1184');
  assert.ok(Math.abs(ratingsAfter[winner] + ratingsAfter[loser] - 2400) < 1e-9, 'Elo update must be zero-sum');
  const beforeSecond = { a: ratingsAfter[winner], b: ratingsAfter[loser] };
  const expectA = 1 / (1 + Math.pow(10, (beforeSecond.b - beforeSecond.a) / 400));
  svc.recordMatch(winner, loser);
  const ratingsTwice = svc.getRatings();
  assert.ok(Math.abs(ratingsTwice[winner] - (beforeSecond.a + 32 * (1 - expectA))) < 1e-9, 'second win must follow Elo expectation');
  assert.ok(Math.abs(ratingsTwice[loser] - (beforeSecond.b - 32 * (1 - expectA))) < 1e-9, 'second loss must mirror the winner delta');
  assert.equal(svc.getStats().tournamentMatches, base.tournamentMatches + 2, 'tournament match count must be 2');
  assert.ok(ratingsTwice[winner] > ratingsTwice[loser], 'winner must outrank loser after two wins');

  // ---------- 阶段 5：按统计加权采样分配资源（方向 + 与打印权重一致） ----------
  const weightsNow = parseWeights(svc.summary(), assert);
  const totalWeight = ROLES.reduce((sum, item) => sum + weightsNow[item], 0);
  assert.ok(Math.abs(totalWeight - 1) < 0.005, `allocated weights must be normalized, got sum=${totalWeight}`);
  const countsBefore = sampleShares(svc, assert);
  for (const item of ROLES) {
    assert.ok(countsBefore[item] > 0, `role ${item} must be reachable under current statistics`);
    assert.ok(
      Math.abs(shareOf(countsBefore, item) - weightsNow[item]) < 0.005,
      `sampled share for ${item} (${shareOf(countsBefore, item)}) must match printed weight (${weightsNow[item]})`,
    );
  }

  // 反例：待评审积压必须把资源推向 reflection。
  for (let i = 0; i < 8; i += 1) svc.recordHypothesis('backlog');
  assert.equal(svc.getStats().hypothesesPendingReview, afterRecord.hypothesesPendingReview + 8, 'backlog must be counted');
  const weightsBacklog = parseWeights(svc.summary(), assert);
  const countsBacklog = sampleShares(svc, assert);
  assert.ok(
    weightsBacklog.reflection > weightsNow.reflection,
    `pending-review backlog must raise reflection weight: ${weightsNow.reflection} -> ${weightsBacklog.reflection}`,
  );
  assert.ok(
    shareOf(countsBacklog, 'reflection') > shareOf(countsBefore, 'reflection'),
    'pending-review backlog must increase reflection resource allocation',
  );

  // 反例：存在高排名假设时必须增配 evolution。
  svc.setTopRanked(3);
  const weightsTop = parseWeights(svc.summary(), assert);
  const countsTop = sampleShares(svc, assert);
  assert.ok(weightsTop.evolution > weightsBacklog.evolution, 'top-ranked hypotheses must raise evolution weight');
  assert.ok(shareOf(countsTop, 'evolution') > shareOf(countsBacklog, 'evolution'), 'top-ranked hypotheses must increase evolution allocation');
  assert.ok(shareOf(countsTop, 'generation') < shareOf(countsBacklog, 'generation'), 'raising evolution share must redistribute away from generation');

  // ---------- 阶段 6：worker 角色注册与队列（进入快照，可恢复） ----------
  const queueBefore = svc.snapshot();
  const queueBeforeParsed = JSON.parse(queueBefore);
  assert.ok(Array.isArray(queueBeforeParsed.queue), 'snapshot must serialize the worker queue');
  const workerIds = [
    svc.registerWorker('generation', () => {}),
    svc.registerWorker('meta-review', () => {}),
  ];
  for (const id of workerIds) assert.ok(typeof id === 'string' && id.length > 0, 'registerWorker must return a worker id');
  assert.ok(workerIds[0] !== workerIds[1], 'worker ids must be unique');
  const queueAfterParsed = JSON.parse(svc.snapshot());
  assert.equal(queueAfterParsed.queue.length, queueBeforeParsed.queue.length + 2, 'queue must grow by the two registered workers');
  const queuedRoles = queueAfterParsed.queue.map((item) => item && item.role);
  assert.ok(queuedRoles.includes('generation') && queuedRoles.includes('meta-review'), 'queue must persist registered worker roles');

  // ---------- 阶段 7：快照与故障后恢复 ----------
  const snap = svc.snapshot();
  const stateAtSnapshot = svc.getStats();
  const ratingsAtSnapshot = svc.getRatings();
  svc.recordHypothesis('post-snapshot');
  svc.recordMatch(`${winner}-x`, `${loser}-y`);
  svc.advanceRound();
  assert.equal(svc.getStats().hypothesesGenerated, stateAtSnapshot.hypothesesGenerated + 1, 'mutation after snapshot must be visible');
  assert.ok(svc.getRatings()[`${winner}-x`] !== undefined, 'mutation after snapshot must add a rating');
  const restoredText = svc.restore(snap);
  assert.ok(typeof restoredText === 'string' && restoredText.length > 0, 'restore must return the restored snapshot');
  const stateRestored = svc.getStats();
  assert.equal(stateRestored.hypothesesGenerated, stateAtSnapshot.hypothesesGenerated, 'restore must roll back generated count');
  assert.equal(stateRestored.hypothesesPendingReview, stateAtSnapshot.hypothesesPendingReview, 'restore must roll back pending count');
  assert.equal(stateRestored.tournamentMatches, stateAtSnapshot.tournamentMatches, 'restore must roll back tournament progress');
  assert.ok(svc.getRatings()[`${winner}-x`] === undefined, 'restore must drop ratings written after the snapshot');
  assert.equal(svc.getRatings()[winner], ratingsAtSnapshot[winner], 'restore must keep pre-snapshot Elo ratings');
  assert.equal(JSON.parse(svc.snapshot()).queue.length, queueBeforeParsed.queue.length + 2, 'restore must keep the snapshot worker queue');
  assert.ok(svc.summary().includes(`generated=${stateAtSnapshot.hypothesesGenerated}`), 'summary must reflect the restored state');

  // ---------- 阶段 8：终止判定（max-rounds 与 target-reached 两个边界） ----------
  const limits = svc.limits && typeof svc.limits === 'object' ? svc.limits : {};
  assert.ok(Number.isInteger(limits.maxRounds) && limits.maxRounds >= 0, 'supervisor must expose integer maxRounds');
  assert.ok(Number.isInteger(limits.targetHypotheses) && limits.targetHypotheses >= 0, 'supervisor must expose integer targetHypotheses');
  const roundsStart = parseRounds(svc.summary(), assert);
  assert.equal(roundsStart.maxRounds, limits.maxRounds, 'summary maxRounds must match the configured limit');
  const midSnap = svc.snapshot();
  const midState = svc.getStats();
  assert.ok(midState.hypothesesPendingReview > 0, 'probe state must carry a pending-review backlog');
  assert.ok(midState.hypothesesGenerated >= limits.targetHypotheses, 'probe state must already meet the hypothesis target');

  let guard = 0;
  while (!svc.termination().terminate && guard <= limits.maxRounds + 5) {
    svc.advanceRound();
    guard += 1;
  }
  const termRounds = svc.termination();
  assert.equal(termRounds.terminate, true, 'supervisor must terminate once max rounds are reached');
  assert.equal(termRounds.reason, 'max-rounds', 'termination reason must be max-rounds');
  assert.equal(parseRounds(svc.summary(), assert).rounds, limits.maxRounds, 'round counter must stop at maxRounds when termination fires');

  // 反例：目标假设数已达到但仍有待评审积压时不得提前终止。
  svc.restore(midSnap);
  assert.equal(parseRounds(svc.summary(), assert).rounds, roundsStart.rounds, 'restore must roll back the round counter below maxRounds');
  const pendingNow = svc.getStats().hypothesesPendingReview;
  for (let i = 0; i < pendingNow; i += 1) svc.recordReview();
  assert.equal(svc.getStats().hypothesesPendingReview, 0, 'draining the backlog must reach zero pending reviews');
  const termTarget = svc.termination();
  assert.equal(termTarget.terminate, true, 'target-reached with an empty backlog must terminate');
  assert.equal(termTarget.reason, 'target-reached', 'termination reason must be target-reached');
  svc.recordReview();
  assert.equal(svc.getStats().hypothesesPendingReview, 0, 'recording an extra review must not drive pending count negative');

  // ---------- 阶段 9：反例（非法输入必须拒绝，且不得污染状态/队列） ----------
  const statsBeforeRejects = svc.getStats();
  const queueLenBeforeRejects = JSON.parse(svc.snapshot()).queue.length;
  expectThrow(() => svc.registerWorker('bogus-role', () => {}), 'RangeError', 'registerWorker with unknown role', assert);
  expectThrow(() => svc.registerWorker('generation', null), 'TypeError', 'registerWorker with non-function handler', assert);
  expectThrow(() => svc.nextRole(1), 'RangeError', 'nextRole(1)', assert);
  expectThrow(() => svc.nextRole(-0.1), 'RangeError', 'nextRole(-0.1)', assert);
  expectThrow(() => svc.setTopRanked(-1), 'TypeError', 'setTopRanked(-1)', assert);
  assert.equal(JSON.parse(svc.snapshot()).queue.length, queueLenBeforeRejects, 'rejected worker registration must not mutate the queue');
  assert.equal(svc.getStats().hypothesesGenerated, statsBeforeRejects.hypothesesGenerated, 'rejected calls must not mutate statistics');
}

/**
 * 真实集成：在全新 Profile 中跑真实 Agent 回合，验证机制状态进入模型实际收到的上下文，
 * 且输入变化（统计/对局/高排名假设）对应请求正文变化。不发起外部模型请求。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.ok(typeof role === 'string' && role.length > 0, `entry ${entryId} must declare its role`);
  assert.equal(typeof runTask, 'function', 'runTask must be provided by the fresh-profile harness');
  const svc = ctx.reflect.get(SERVICE);
  assert.ok(
    svc && typeof svc.summary === 'function' && typeof svc.getStats === 'function',
    `${SERVICE} must be registered in a fresh real profile`,
  );

  const startStats = svc.getStats();
  const startRounds = parseRounds(svc.summary(), assert).rounds;
  const startTopRanked = parseNumber(svc.summary(), 'topRanked', assert);
  const tag = Math.random().toString(36).slice(2, 8);

  // ---------- 阶段 1：真实调度状态 → 真实模型请求正文 ----------
  let turn1 = null;
  let nativeAgent = null;
  const first = await runTask({
    prompt: '请依据当前 Co-Scientist 调度摘要继续编排下一轮。',
    responses: ['已按当前调度摘要继续编排下一轮。'],
    before: (agent) => {
      if (agent) nativeAgent = nativeAgent || agent;
      if (turn1) return;
      svc.recordHypothesis('integration-literature');
      svc.recordHypothesis('integration-debate');
      svc.recordReview();
      svc.advanceRound();
      const stats = svc.getStats();
      turn1 = {
        stats,
        summary: svc.summary(),
        rounds: parseRounds(svc.summary(), assert).rounds,
      };
    },
    after: (agent, { requests, events }) => {
      if (agent) nativeAgent = nativeAgent || agent;
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'real Agent round must produce at least one model request');
      const body = requestText(requests[0]);
      assert.ok(body.includes('请依据当前 Co-Scientist 调度摘要继续编排下一轮。'), 'user prompt must reach the model request body');
      assert.ok(body.includes(MARKER), 'supervisor scheduling state must be visible in the model request body');
      assert.equal(countOccurrences(body, MARKER), 1, 'supervisor state must be injected exactly once per request body');
      assert.ok(
        body.includes(`generated=${turn1.stats.hypothesesGenerated}`),
        `request body must carry the live generated count ${turn1.stats.hypothesesGenerated}`,
      );
      assert.ok(body.includes(`rounds=${turn1.rounds}/`), `request body must carry the live round counter ${turn1.rounds}`);
      assert.ok(Array.isArray(events) && events.length >= 1, 'real session events must be recorded for the turn');
    },
  });
  assert.equal(svc.getStats().hypothesesGenerated, startStats.hypothesesGenerated + 2, 'supervisor must count the two hypotheses recorded in the real turn');
  assert.equal(parseRounds(svc.summary(), assert).rounds, startRounds + 1, 'supervisor must advance exactly one round');
  assert.ok(nativeAgent && typeof nativeAgent === 'object', 'a native Agent handle must drive the turn');
  assert.equal(typeof nativeAgent.whenIdle, 'function', 'native Agent (whenIdle) must be retained, not replaced by a custom run');
  assert.equal(typeof nativeAgent.cancel, 'function', 'native Agent (cancel) must be retained');

  // ---------- 阶段 2：输入变化（对局 + 高排名假设）→ 请求正文变化 ----------
  const turn2 = { stats: null, summary: null };
  const second = await runTask({
    prompt: '记录一次锦标赛对局后继续编排。',
    responses: ['已记录对局并更新调度摘要。'],
    before: () => {
      if (turn2.stats) return;
      svc.recordMatch(`${tag}-m1`, `${tag}-m2`);
      svc.recordHypothesis('integration-evolution');
      svc.setTopRanked(2);
      turn2.stats = svc.getStats();
      turn2.summary = svc.summary();
    },
    after: (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'second real Agent round must produce a model request');
      const body = requestText(requests[0]);
      assert.ok(body.includes(MARKER), 'updated scheduling state must still reach the model request body');
      assert.equal(countOccurrences(body, MARKER), 1, 'updated state must not duplicate the supervisor section');
      assert.ok(
        body.includes(`generated=${turn2.stats.hypothesesGenerated}`),
        `request body must carry the updated generated count ${turn2.stats.hypothesesGenerated}`,
      );
      assert.ok(body.includes(`matches=${turn2.stats.tournamentMatches}`), `request body must carry the updated match count ${turn2.stats.tournamentMatches}`);
      assert.ok(body.includes('topRanked=2'), 'request body must carry the updated top-ranked count');
      assert.ok(Array.isArray(events) && events.length >= 1, 'second turn must record real session events');
    },
  });

  const firstBody = requestText(first.requests[0]);
  if (startTopRanked !== 2) {
    assert.ok(!firstBody.includes('topRanked=2'), 'the earlier turn must not already show the later top-ranked count');
  }
  assert.ok(
    !firstBody.includes(`generated=${turn2.stats.hypothesesGenerated}`) || turn2.stats.hypothesesGenerated === turn1.stats.hypothesesGenerated,
    'the earlier turn must not already show the later generated count',
  );

  const ratings = svc.getRatings();
  assert.ok(ratings[`${tag}-m1`] > 1200 && ratings[`${tag}-m2`] < 1200, 'matches recorded in the real turn must update Elo ratings');
  assert.equal(svc.getStats().tournamentMatches, startStats.tournamentMatches + 1, 'supervisor must count the match recorded in the turn');
  assert.equal(svc.getStats().hypothesesGenerated, startStats.hypothesesGenerated + 3, 'supervisor must count all hypotheses over both turns');
  assert.ok(turn1.summary !== turn2.summary, 'scheduling summary must change when mechanism inputs change');
  assert.ok(Array.isArray(second.requests) && second.requests.length >= 1, 'second turn must expose real requests');
}