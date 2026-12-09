// LOCKED: false
/**
 * 独立验收：Robin 阶段流水线 + BTL 成对比较排序（orchestration 扩展，不替换 AgentFactory）。
 * 来源依据（Nature 2026 Robin 方法）：固定阶段顺序 disease→questions→crow_review→mechanisms→
 * assay_reports→assay_ranking→candidates→falcon_reports→candidate_ranking→await_experiment→
 * finch_analysis→insights→（下一轮 questions 或停止）；候选 ≤25 时全部 round-robin 配对，
 * >25 时按确定性抽样至多 maxComparisons 对；BTL(MM) 估计强度并排序。
 * 只用真实 ctx 中已注册的服务与真实宿主提示组装，不导入插件纯函数、不构造假 ctx。
 */

const SERVICE_NAME = 'robinStagePipelineService';
const STAGES = [
  'disease',
  'questions',
  'crow_review',
  'mechanisms',
  'assay_reports',
  'assay_ranking',
  'candidates',
  'falcon_reports',
  'candidate_ranking',
  'await_experiment',
  'finch_analysis',
  'insights',
];
const NEXT = {
  disease: 'questions',
  questions: 'crow_review',
  crow_review: 'mechanisms',
  mechanisms: 'assay_reports',
  assay_reports: 'assay_ranking',
  assay_ranking: 'candidates',
  candidates: 'falcon_reports',
  falcon_reports: 'candidate_ranking',
  candidate_ranking: 'await_experiment',
  await_experiment: 'finch_analysis',
  finch_analysis: 'insights',
  insights: 'questions',
};

function getService(ctx) {
  const reflected =
    ctx && ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined;
  return reflected ?? (ctx ? ctx[SERVICE_NAME] : undefined);
}

function promptTexts(assembled) {
  const out = [];
  for (const key of ['sections', 'contexts']) {
    const list = assembled && Array.isArray(assembled[key]) ? assembled[key] : [];
    for (const item of list) {
      if (item && typeof item.text === 'string' && item.text.length > 0) out.push(item.text);
    }
  }
  return out;
}

function countOccurrences(haystack, needle) {
  if (typeof haystack !== 'string' || typeof needle !== 'string' || needle.length === 0) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) return count;
    count += 1;
    from = idx + needle.length;
  }
}

function pairKey(pair) {
  const [a, b] = pair;
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

function expectThrows(assert, fn, pattern, label) {
  let message = null;
  try {
    fn();
  } catch (err) {
    message = String((err && err.message) || err);
  }
  assert.ok(message !== null, `${label}: 应抛错`);
  assert.match(message, pattern, `${label}: 错误信息不符`);
}

/** 阶段一：真实已加载插件行为。 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'orchestration', `entry ${entryId} 的角色应为 orchestration`);
  const service = getService(ctx);
  assert.ok(service && typeof service === 'object', `${SERVICE_NAME} 必须由真实 ctx 提供`);
  assert.ok(typeof service.advance === 'function', '服务必须暴露 advance');
  assert.ok(typeof service.snapshot === 'function', '服务必须暴露 snapshot');

  // (1) 固定阶段顺序 + 前置条件
  assert.deepEqual(service.stages, STAGES, '阶段表必须与论文控制流程一致');
  let snap = service.reset();
  assert.equal(snap.stage, 'disease', 'reset 后应从 disease 开始');
  assert.equal(snap.round, 1, 'reset 后轮次应为 1');
  assert.equal(snap.finished, false, 'reset 后不应处于完成态');
  assert.equal(snap.history.length, 0, 'reset 应清空轨迹');

  const seen = [snap.stage];
  let stageBlock = null;
  for (let i = 1; i < STAGES.length; i += 1) {
    snap = service.advance({ step: i, note: 'independent runtime' });
    seen.push(snap.stage);
    if (snap.stage === 'crow_review') {
      // (5) 提示上下文：当前阶段/轮次/待办阶段进入真实组装结果，且只注册一次
      const assembled = await ctx.systemPrompt.assemble({});
      const texts = promptTexts(assembled);
      const matching = [...new Set(texts.filter((t) => /crow_review/.test(t)))].sort(
        (a, b) => a.length - b.length,
      );
      assert.ok(matching.length >= 1, '真实提示组装结果须含阶段上下文');
      const text = matching[0];
      assert.match(text, /stage[^\n]*crow_review/i, '提示须写出当前阶段');
      assert.match(text, /round[^\n]*\b1\b/i, '提示须写出当前轮次');
      assert.ok(text.includes('insights') && text.includes('finch_analysis'), '提示须写出待办阶段');
      assert.ok(!/finished:\s*yes/i.test(text), '未完成时不得声称已完成');
      stageBlock = text;
    }
  }
  assert.deepEqual(seen, STAGES, 'advance 必须严格按固定顺序推进，不得跳阶');
  assert.equal(snap.stage, 'insights');
  assert.equal(snap.round, 1, '首轮内推进不应改变轮次');
  assert.equal(snap.nextStage, 'questions', '首轮末端的下一阶段应为下一轮 questions');

  const firstRoundHistory = service.snapshot().history;
  assert.equal(firstRoundHistory.length, STAGES.length - 1, '每轮应有 11 条阶段轨迹');
  for (const h of firstRoundHistory) {
    assert.equal(h.to, NEXT[h.from], `轨迹 ${h.from}->${h.to} 必须匹配固定转移表`);
    assert.equal(h.round, 1, '首轮轨迹轮次应为 1');
    assert.equal(h.finished, false, '非终结轨迹不得标记完成');
  }

  // 从真实提示中读取轮次预算，避免把实现默认值写死进检查
  const budget = /round[^\n]*?\b(\d+)\s+of\s+(\d+)/i.exec(stageBlock);
  assert.ok(budget, '提示须给出“当前轮次 of 上限”的轮次预算');
  assert.equal(Number(budget[1]), 1, '轮次预算的当前值应为 1');
  const maxRounds = Number(budget[2]);
  assert.ok(Number.isInteger(maxRounds) && maxRounds >= 2, 'maxRounds 上限应为 ≥2 的整数');

  // (2) 轮次控制：每轮翻转回 questions，达上限后进入完成态且不可再推进
  let roundsSeen = 1;
  let guard = 0;
  for (;;) {
    const before = snap;
    snap = service.advance({ wrap: true });
    guard += 1;
    if (snap.finished) break;
    if (snap.round > before.round) roundsSeen += 1;
    assert.equal(snap.stage, 'questions', '跨轮后必须回到 questions');
    assert.ok(snap && 'nextStage' in snap, 'snapshot 必须包含 nextStage');
    if (guard > (maxRounds + 2) * STAGES.length) assert.fail('流水线未在 maxRounds 内结束');
  }
  assert.equal(snap.finished, true, '达到 maxRounds 后必须结束');
  assert.equal(snap.round, maxRounds, '结束轮次必须等于 maxRounds 上限');
  assert.equal(roundsSeen, maxRounds, '实际推进轮数必须等于 maxRounds');
  assert.ok(['insights', 'done'].includes(snap.stage), '应在 insights/done 处结束');
  assert.equal(snap.nextStage, null, '完成态不得再有下一阶段');

  const finalHistory = service.snapshot().history;
  const terminal = finalHistory[finalHistory.length - 1];
  assert.equal(terminal.finished, true, '最后一条轨迹应标记完成');
  assert.equal(terminal.to, null, '结束记录不得指向新阶段');
  assert.equal(terminal.round, maxRounds, '结束记录轮次应为 maxRounds');
  assert.ok(finalHistory.length >= (STAGES.length - 1) * maxRounds, '轨迹须记录每轮阶段');
  let lastRound = 0;
  for (const h of finalHistory.slice(0, -1)) {
    assert.equal(h.finished, false, '非终结轨迹不得标记完成');
    assert.equal(h.to, NEXT[h.from], `轨迹 ${h.from}->${h.to} 必须匹配固定转移表`);
    assert.ok(h.round >= lastRound, '轨迹轮次必须单调不减');
    lastRound = h.round;
  }
  for (let r = 1; r <= maxRounds; r += 1) {
    const reached = [...new Set(finalHistory.filter((h) => h.round === r && h.to).map((h) => h.to))].sort();
    assert.deepEqual(reached, STAGES.slice(1).sort(), `第 ${r} 轮须记录完整阶段轨迹`);
  }
  expectThrows(assert, () => service.advance(), /already finished/i, '完成后 advance 必须被拒绝');
  expectThrows(assert, () => service.finish('again'), /already finished/i, '重复 finish 必须被拒绝');

  const finishedTexts = promptTexts(await ctx.systemPrompt.assemble({}));
  assert.ok(finishedTexts.some((t) => /stage[^\n]*(insights|done)/i.test(t)), '完成态提示须停在结束阶段');
  assert.ok(!finishedTexts.includes(stageBlock), '阶段推进必须改变真实提示文本');

  // reset 恢复可推进状态
  const resetAgain = service.reset();
  assert.equal(resetAgain.finished, false);
  assert.equal(service.advance().stage, 'questions', 'reset 后应可再次推进');

  // (3) 成对比较采样
  const small = service.buildPairings(['a', 'b', 'c']);
  assert.equal(small.length, 3, '3 个候选应生成 3 个 round-robin 配对');
  assert.deepEqual(
    [...new Set(small.map(pairKey))].sort(),
    ['a\u0000b', 'a\u0000c', 'b\u0000c'].sort(),
    '小集合必须覆盖全部两两配对',
  );

  const ids24 = Array.from({ length: 24 }, (_, i) => `cand${String(i).padStart(2, '0')}`);
  const full = service.buildPairings(ids24);
  assert.equal(full.length, (24 * 23) / 2, '24 个候选（≤25）必须生成全部 276 对');
  assert.equal(new Set(full.map(pairKey)).size, full.length, 'round-robin 配对不得重复');
  assert.deepEqual(
    new Set(full.map(pairKey)),
    new Set(ids24.flatMap((a, i) => ids24.slice(i + 1).map((b) => pairKey([a, b])))),
    'round-robin 必须恰好覆盖所有 i<j 配对',
  );

  const ids25 = Array.from({ length: 25 }, (_, i) => `c25_${i}`);
  assert.equal(service.buildPairings(ids25).length, (25 * 24) / 2, '25 个候选（阈值内）仍须全部配对');

  const ids26 = Array.from({ length: 26 }, (_, i) => `c26_${i}`);
  const capped = service.buildPairings(ids26);
  assert.ok(capped.length > 0 && capped.length < (26 * 25) / 2, '>25 个候选应抽样而非全量');
  assert.equal(new Set(capped.map(pairKey)).size, capped.length, '抽样配对不得重复');
  for (const [a, b] of capped) {
    assert.ok(ids26.includes(a) && ids26.includes(b) && a !== b, '抽样配对必须来自候选集合');
  }
  const realRandom = Math.random;
  let randomTouched = false;
  Math.random = () => {
    randomTouched = true;
    return 0.5;
  };
  let repeat;
  try {
    repeat = service.buildPairings(ids26);
  } finally {
    Math.random = realRandom;
  }
  assert.equal(randomTouched, false, '抽样不得依赖 Math.random');
  assert.deepEqual(repeat, capped, '同一输入必须得到确定性相同的抽样');
  const seeded = service.buildPairings(ids26, { seed: 'independent-seed' });
  assert.notDeepEqual(seeded, capped, '不同 seed 应产生不同抽样');
  assert.deepEqual(service.buildPairings(ids26, { seed: 'independent-seed' }), seeded, 'seed 必须确定');
  const limited = service.buildPairings(ids26, { maxComparisons: 7, seed: 'independent-seed' });
  assert.equal(limited.length, 7, 'maxComparisons 必须限制配对数量');
  assert.equal(new Set(limited.map(pairKey)).size, 7, '受限配对也不得重复');

  expectThrows(assert, () => service.buildPairings(['a', 'a']), /duplicate/i, '重复 id 必须拒绝');
  expectThrows(assert, () => service.buildPairings(['a', '']), /non-empty|string/i, '空 id 必须拒绝');
  expectThrows(assert, () => service.buildPairings('nope'), /array/i, '非数组输入必须拒绝');

  // (4) BTL 排序：MM 强度 + 稳定排序 + 退化情形
  const transitive = service.rankBTL(
    ['a', 'b', 'c'],
    [
      { a: 'a', b: 'b', winner: 'a' },
      { a: 'a', b: 'c', winner: 'a' },
      { a: 'b', b: 'c', winner: 'b' },
    ],
  );
  assert.deepEqual(transitive.map((r) => r.id), ['a', 'b', 'c'], '全胜者应排第一且传递关系成立');
  assert.deepEqual(transitive.map((r) => r.rank), [1, 2, 3], 'rank 必须从 1 连续编号');
  assert.deepEqual(transitive.map((r) => r.wins), [2, 1, 0], '胜负统计必须准确');
  assert.deepEqual(transitive.map((r) => r.games), [2, 2, 2], '场次统计必须准确');
  assert.ok(transitive[0].strength > transitive[1].strength, '强度须随排序严格下降');
  assert.ok(transitive[1].strength > transitive[2].strength, '强度须随排序严格下降');
  for (const r of transitive) assert.ok(Number.isFinite(r.strength), '强度必须是有限数');

  const tieAndUncompared = service.rankBTL(['a', 'b', 'c'], [{ a: 'a', b: 'b', winner: 'tie' }]);
  assert.equal(tieAndUncompared.length, 3, '未比较候选也必须出现在排序中');
  const tieA = tieAndUncompared.find((r) => r.id === 'a');
  const tieB = tieAndUncompared.find((r) => r.id === 'b');
  const lonely = tieAndUncompared.find((r) => r.id === 'c');
  assert.deepEqual([tieA.wins, tieA.games], [0.5, 1], '平局须各计 0.5 胜 1 场');
  assert.deepEqual([tieB.wins, tieB.games], [0.5, 1], '平局须各计 0.5 胜 1 场');
  assert.ok(Math.abs(tieA.strength - tieB.strength) < 1e-12, '对称平局双方强度应相同');
  assert.equal(lonely.games, 0, '未比较候选场次为 0');
  assert.equal(lonely.wins, 0, '未比较候选胜场为 0');
  assert.ok(Number.isFinite(lonely.strength), '未比较候选强度必须有限');
  assert.equal(tieAndUncompared[tieAndUncompared.length - 1].id, 'c', '未比较候选应排在已比较候选之后');
  assert.equal(tieAndUncompared[0].rank, 1);

  // 全胜/全负退化：全胜者第一，全负者最后
  const sweep = service.rankBTL(
    ['win', 'mid', 'lose'],
    [
      { a: 'win', b: 'mid', winner: 'win' },
      { a: 'win', b: 'lose', winner: 'win' },
      { a: 'mid', b: 'lose', winner: 'mid' },
      { a: 'win', b: 'lose', winner: 'win' },
    ],
  );
  assert.deepEqual(sweep.map((r) => r.id), ['win', 'mid', 'lose'], '全胜/全负必须产生稳定顺序');
  assert.ok(sweep[0].strength > sweep[sweep.length - 1].strength, '第一名强度须高于末位');
  assert.ok(sweep.every((r) => Number.isFinite(r.strength)), '退化情形也不得出现 NaN/Infinity');

  // 循环胜负（a>b>c>a）应对称：强度相等，排序确定
  const cycle = service.rankBTL(
    ['p', 'q', 'r'],
    [
      { a: 'p', b: 'q', winner: 'p' },
      { a: 'q', b: 'r', winner: 'q' },
      { a: 'r', b: 'p', winner: 'r' },
    ],
  );
  const strengths = cycle.map((r) => r.strength);
  assert.ok(
    Math.max(...strengths) - Math.min(...strengths) < 1e-9,
    '对称循环胜负应得到近似相等的强度',
  );
  assert.deepEqual(cycle.map((r) => r.id), ['p', 'q', 'r'], '完全对称时按 id 确定性排序');
  assert.deepEqual(service.rankBTL(['p', 'q', 'r'], [
    { a: 'p', b: 'q', winner: 'p' },
    { a: 'q', b: 'r', winner: 'q' },
    { a: 'r', b: 'p', winner: 'r' },
  ]), cycle, 'BTL 结果必须确定可重复');

  expectThrows(
    assert,
    () => service.rankBTL(['x', 'y'], [{ a: 'x', b: 'q', winner: 'x' }]),
    /unknown id/i,
    '未知候选必须拒绝',
  );
  expectThrows(
    assert,
    () => service.rankBTL(['x', 'y'], [{ a: 'x', b: 'x', winner: 'x' }]),
    /distinct/i,
    '自比较必须拒绝',
  );
  expectThrows(
    assert,
    () => service.rankBTL(['x', 'y'], [{ a: 'x', b: 'y', winner: 'q' }]),
    /winner/i,
    '非法胜者必须拒绝',
  );
  expectThrows(assert, () => service.rankBTL(['x', 'y'], 'nope'), /array/i, '比较列表必须为数组');

  // 收尾：保持可复现初始态
  service.reset();
}

function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && typeof block === 'object' && typeof block.text === 'string' && block.text.length > 0) {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.map(messageText).filter((t) => t.length > 0).join('\n');
}

/** 阶段二：全新真实 Profile 中的完整 Agent 回合。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'orchestration', `entry ${entryId} 的角色应为 orchestration`);
  const service = getService(ctx);
  assert.ok(service && typeof service.advance === 'function', `${SERVICE_NAME} 必须由真实 ctx 提供`);
  assert.equal(typeof runTask, 'function', 'runTask 必须可用');

  const observed = {};
  const prompt = '按当前发现流水线阶段做一次最小探针，输出阶段标记后结束。';

  const result = await runTask({
    prompt,
    responses: [
      {
        tool: 'bash',
        arguments: {
          command: 'echo ROBIN_STAGE_PROBE',
          description: 'Echo discovery pipeline stage probe marker',
        },
      },
      '阶段探针完成。',
    ],
    before: async (agent) => {
      // 真实工具契约核对：原生 bash 的 command 与 description 均为必填
      const definitions = await ctx.tools.definitions(agent);
      const list = Array.isArray(definitions)
        ? definitions
        : definitions && typeof definitions === 'object'
          ? Object.values(definitions)
          : [];
      const bash = list.find((d) => d && (d.name === 'bash' || d.id === 'bash'));
      assert.ok(bash, '真实 Agent 必须提供原生 bash 工具以执行探针');
      const raw = JSON.stringify(bash);
      assert.ok(raw.includes('"command"'), 'bash 契约须包含 command 参数');
      assert.ok(raw.includes('"description"'), 'bash 契约须包含 description 参数');

      // 通过真实服务设定任务输入：把流水线推进到 crow_review
      const reset = service.reset();
      assert.equal(reset.stage, 'disease', 'reset 后应从 disease 开始');
      service.advance({ note: 'integration' });
      const snap = service.advance({ note: 'integration' });
      assert.equal(snap.stage, 'crow_review', '真实服务必须能把阶段设为 crow_review');
      assert.equal(snap.round, 1, '首轮轮次应为 1');
      observed.stage = snap.stage;
      observed.round = snap.round;

      const texts = promptTexts(await ctx.systemPrompt.assemble({}));
      const blocks = [...new Set(texts.filter((t) => /crow_review/.test(t)))].sort(
        (a, b) => a.length - b.length,
      );
      assert.ok(blocks.length >= 1, '真实提示组装结果须含阶段上下文');
      observed.block = blocks[0];
      observed.stageTokenCount = countOccurrences(observed.block, 'crow_review');
      assert.ok(observed.stageTokenCount >= 1, '阶段上下文须写出当前阶段名');
      assert.match(observed.block, /stage[^\n]*crow_review/i, '提示须写出当前阶段');
      assert.ok(observed.block.includes('insights'), '提示须写出下游待办阶段');
    },
    after: async (agent, { requests, events } = {}) => {
      assert.ok(Array.isArray(requests) && requests.length >= 2, '任务应包含工具调用回合与后续回合');
      assert.ok(Array.isArray(events) && events.length > 0, '任务应产生真实会话事件');

      const first = requestText(requests[0]);
      const second = requestText(requests[1]);
      assert.ok(first.includes(prompt), '第一个请求须包含真实用户任务');
      assert.ok(first.includes(observed.block), '模型实际请求须包含服务登记的阶段上下文');
      assert.equal(
        countOccurrences(first, 'crow_review'),
        observed.stageTokenCount,
        '单个请求正文中阶段信息不得被重复注入（计数须等于阶段上下文自身出现次数）',
      );
      assert.match(first, /stage[^\n]*crow_review/i, '模型可见正文须带当前阶段');
      assert.ok(first.includes('insights'), '模型可见正文须带下游待办阶段');
      assert.match(second, /ROBIN_STAGE_PROBE/, '工具真实执行结果须回到下一请求（证明回合真的运行）');
      assert.ok(
        !/invalid description|expected a non-empty string|tool not found|unknown tool/i.test(second),
        '工具调用不得因参数或缺失工具失败',
      );

      // 真实服务状态变化必须继续驱动组装结果：推进后提示应写成新阶段
      const advanced = service.advance({ note: 'integration-after' });
      assert.equal(advanced.stage, 'mechanisms', '真实服务推进应从 crow_review 到 mechanisms');
      const nextTexts = promptTexts(await ctx.systemPrompt.assemble({}));
      const nextBlocks = [...new Set(nextTexts.filter((t) => /mechanisms/.test(t)))].sort(
        (a, b) => a.length - b.length,
      );
      assert.ok(nextBlocks.length >= 1, '推进后真实提示须含新的阶段上下文');
      assert.match(nextBlocks[0], /stage[^\n]*mechanisms/i, '组装结果须反映新的当前阶段');
      assert.notEqual(nextBlocks[0], observed.block, '阶段推进必须改变真实提示文本');
      assert.ok(
        !/stage[^\n]*crow_review/i.test(nextBlocks[0]),
        '推进后不得再声称当前阶段是 crow_review',
      );

      // 保留证据
      observed.requests = requests.length;
      observed.events = events.length;
      service.reset();
    },
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask 必须返回真实模型请求');
  assert.ok(result.requests.length >= 2, 'runTask 结果须包含至少两个模型请求');
  assert.equal(observed.stage, 'crow_review', '任务开始时阶段输入须实际生效');
}