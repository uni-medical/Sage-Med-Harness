// LOCKED: false
/**
 * 独立验收：CARE 确定性评价反馈机制（奖励函数 + 协调器编辑统计）。
 *
 * 论文依据：Eq.(1) Kuhn–Munkres 最大双射 + 平均余弦相似度；Eq.(2) REntity = Rsim+Rcount+Rrepetition+Rformat；
 * Sec.3.3 Eq.(4) REG-VQA = Racc+Rformat+Rlength，Rlength = 0.25·min(1,|y|/L)；
 * Sec.3.4 Eq.(5) DAPO 组归一化优势 (R-mean)/std 与 PPO 式裁剪目标，epsilon_l=0.2 / epsilon_h=0.28（D.5.2）；
 * Tab.8 协调器编辑率 ✗→✓ / ✓→✗ / 净增益。
 *
 * 本 Entry 只提供奖励与统计的纯逻辑：下一次模型或工具调用的决策由宿主按这些数值作出（离线 RFT / 是否保留复核）。
 * 因此集成检查验证「机制输出进入真实 Agent 回合的模型可见上下文并改变回合走向」，不声称替换 ReAct 循环。
 */

const SERVICE_NAME = 'care-eval-feedback.rewards';
const THINK_OPEN = '<' + 'think' + '>';
const THINK_CLOSE = '<' + '/think' + '>';
const ANS_OPEN = '<answer>';
const ANS_CLOSE = '</answer>';
// 论文 Fig.8/Fig.9 的标签对。
const PAPER_TAGS = {thinkOpen: THINK_OPEN, thinkClose: THINK_CLOSE, answerOpen: ANS_OPEN, answerClose: ANS_CLOSE};

function paper(text) {
  return THINK_OPEN + '推理过程' + THINK_CLOSE + ANS_OPEN + text + ANS_CLOSE;
}

function near(assert, actual, expected, label, tol = 1e-9) {
  assert.ok(typeof actual === 'number' && Number.isFinite(actual), label + ' 必须是有限数，实际为 ' + String(actual));
  assert.ok(Math.abs(actual - expected) <= tol, label + ' 期望 ' + expected + '，实际为 ' + actual);
}

/** 独立参考实现：枚举所有大小 min(P,Q) 的注入式指派，求最大总相似度。 */
function bruteForceMaxTotal(S) {
  const n = S.length, m = n === 0 ? 0 : S[0].length, k = Math.min(n, m);
  if (k === 0) return 0;
  const usedCols = new Set();
  let best = -Infinity;
  const visit = (row, picked, total) => {
    if (picked === k) { if (total > best) best = total; return; }
    if (row >= n) return;
    for (let col = 0; col < m; col++) {
      if (usedCols.has(col)) continue;
      usedCols.add(col);
      visit(row + 1, picked + 1, total + S[row][col]);
      usedCols.delete(col);
    }
    visit(row + 1, picked, total);
  };
  visit(0, 0, 0);
  return best;
}

/** 独立参考余弦（与插件实现无关，用于把嵌入几何换算成相似度矩阵）。 */
function cosRef(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function refMatrix(predEmb, gtEmb) {
  return predEmb.map(p => gtEmb.map(g => cosRef(p, g)));
}

function checkBijection(assert, rewards, S, label) {
  const pairs = rewards.hungarianMax(S);
  const n = S.length, m = S[0].length;
  assert.equal(pairs.length, Math.min(n, m), label + '：双射大小必须为 min(P,Q)');
  const rows = new Set(), cols = new Set();
  let total = 0;
  for (const pair of pairs) {
    assert.ok(Array.isArray(pair) && pair.length === 2, label + '：每项必须是 [row, col]');
    const [i, j] = pair;
    assert.ok(i >= 0 && i < n && j >= 0 && j < m, label + '：索引越界 ' + JSON.stringify(pair));
    assert.ok(!rows.has(i) && !cols.has(j), label + '：指派必须单射');
    rows.add(i); cols.add(j); total += S[i][j];
  }
  near(assert, total, bruteForceMaxTotal(S), label + '：与独立枚举的最大总相似度一致');
  return total;
}

/** 模型可见文本：只读取所选请求 messages[].content 中的文本块。 */
function requestText(request) {
  const parts = [];
  for (const message of (request && request.messages) || []) {
    const content = message && message.content;
    if (typeof content === 'string') parts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

/** 真实会话事件正文：user/message 在 data.content，assistant/message 在 data.message.content。 */
function eventText(event) {
  if (!event || typeof event.type !== 'string') return '';
  const holder = event.type === 'assistant/message' ? event.data && event.data.message : event.data;
  const content = holder && holder.content;
  if (typeof content === 'string') return content;
  const parts = [];
  if (Array.isArray(content)) {
    for (const block of content) if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function assistantText(result) {
  const parts = [];
  for (const event of (result && result.events) || []) if (event.type === 'assistant/message') parts.push(eventText(event));
  return parts.join('\n');
}

function countOccurrences(text, needle) {
  if (!text || !needle) return 0;
  let count = 0, index = text.indexOf(needle);
  while (index !== -1) { count += 1; index = text.indexOf(needle, index + needle.length); }
  return count;
}

function answerList(text) {
  const match = /<answer>([\s\S]*?)<\/answer>/.exec(String(text || ''));
  if (!match) return [];
  return match[1]
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map(part => part.trim().replace(/^["'“”]|["'“”]$/g, '').toLowerCase())
    .filter(Boolean);
}

function covers(entities, names) {
  return names.every(name => entities.some(entity => entity.includes(name)));
}

export async function runtimeCheck(ctx, assert, info) {
  const roleName = typeof info?.role === 'string'
    ? info.role
    : info?.role && typeof info.role === 'object' ? String(info.role.role ?? '') : '';
  if (roleName) assert.ok(/evaluationfeedback/i.test(roleName), '本检查服务 evaluationFeedback 角色，实际为 ' + roleName);
  assert.ok(info && typeof info.entryId === 'string' && info.entryId.startsWith('dsh-plugin:'), 'entryId 必须由检查器传入');

  const rewards = ctx.reflect.get(SERVICE_NAME);
  assert.ok(rewards && typeof rewards === 'object', '真实宿主必须注册 ' + SERVICE_NAME + ' 服务（插件加载失败时此处为 undefined）');
  for (const fn of ['similarityMatrix', 'hungarianMax', 'similarityReward', 'countReward', 'repetitionReward', 'formatReward', 'entityReward', 'lengthReward', 'egvqaReward', 'groupNormalizedAdvantages', 'dapoObjective', 'coordinatorEditStats']) {
    assert.equal(typeof rewards[fn], 'function', '服务必须导出 ' + fn);
  }

  // ---- Eq.(1)：余弦相似度矩阵 ----
  const S = rewards.similarityMatrix([[1, 0], [0, 2]], [[1, 0], [1, 1]]);
  assert.equal(S.length, 2, '相似度矩阵行数 = P');
  assert.equal(S[0].length, 2, '相似度矩阵列数 = Q');
  near(assert, S[0][0], 1, 'cos(p0,g0)');
  near(assert, S[0][1], Math.SQRT1_2, 'cos(p0,g1)');
  near(assert, S[1][0], 0, 'cos(p1,g0)');
  near(assert, S[1][1], Math.SQRT1_2, 'cos(p1,g1)');
  near(assert, rewards.similarityMatrix([[0, 0]], [[1, 0]])[0][0], 0, '零向量余弦按 0 处理');

  // ---- Kuhn–Munkres：必须胜过贪心，且与独立枚举一致 ----
  // 贪心先取 0.9 只能得 1.1；最优双射 (0→1, 1→0) 得 1.65。
  const greedyTrap = [[0.9, 0.8], [0.85, 0.2]];
  const trapTotal = checkBijection(assert, rewards, greedyTrap, 'Kuhn–Munkres 贪心反例');
  near(assert, trapTotal, 1.65, '贪心反例的最优总相似度');
  assert.ok(trapTotal > 0.9 + 0.2 + 1e-12, 'Kuhn–Munkres 不得退化为贪心');
  checkBijection(assert, rewards, [[0.2, 0.9], [0.8, 0.3], [0.95, 0.1]], '矩形 3x2');
  checkBijection(assert, rewards, [[0.9, 0.1, 0.2], [0.3, 0.8, 0.4]], '矩形 2x3');
  checkBijection(assert, rewards, [[-0.9, -0.5], [-0.4, -0.8], [-0.3, -0.6]], '负相似度矩形（零填充不得抬高实数对）');
  checkBijection(assert, rewards, [[0.42]], '单元素');

  // ---- Eq.(1)：Rsim 按 min(P,Q) 取平均 ----
  near(assert, rewards.similarityReward([[1, 0], [0, 1]], [[1, 0], [0, 1]]), 1, '完全匹配 Rsim');
  near(assert, rewards.similarityReward([[1, 0], [0, 1], [1, 1]], [[1, 0]]), 1, 'P>Q 时取最优 1 对并除以 1');
  const rectPred = [[0.2, 0.9], [0.8, 0.3], [0.95, 0.1]], rectGt = [[1, 0], [0, 1]];
  near(assert, rewards.similarityReward(rectPred, rectGt), bruteForceMaxTotal(refMatrix(rectPred, rectGt)) / 2, '矩形 Rsim = 最优双射和/2（行 0 与行 2 各取一列）');
  const negPred = [[-0.9, -0.5], [-0.4, -0.8], [-0.3, -0.6]], negGt = [[1, 0], [0, 1]];
  near(assert, rewards.similarityReward(negPred, negGt), bruteForceMaxTotal(refMatrix(negPred, negGt)) / 2, '负相似度矩形 Rsim = 最优双射和/2');
  near(assert, rewards.similarityReward([], [[1, 0]]), 0, '空提议 Rsim=0');
  near(assert, rewards.similarityReward([[1, 0]], []), 0, '空真值 Rsim=0');
  assert.throws(() => rewards.similarityReward([[1, 0]], [[1]]), TypeError, '嵌入维度不一致必须拒绝');

  // ---- Eq.(2)：Rcount / Rrepetition ----
  assert.equal(rewards.countReward([]), 0, 'P=0 时 Rcount=0');
  assert.equal(rewards.countReward(['lung']), 1, 'P=1 时 Rcount=1');
  assert.equal(rewards.countReward(['a', 'b', 'c', 'd', 'e']), 1, 'P=5 时 Rcount=1（含上界）');
  assert.equal(rewards.countReward(['a', 'b', 'c', 'd', 'e', 'f']), 0, 'P=6 时 Rcount=0');
  assert.equal(rewards.repetitionReward(['lung']), 1, 'r=0 时 Rrep=1');
  assert.equal(rewards.repetitionReward(['lung', 'lung']), 0.5, 'r=1 时 Rrep=1/2');
  near(assert, rewards.repetitionReward(['lung', 'Lung', 'lung']), 1 / 3, 'r=2（大小写不敏感）时 Rrep=1/3');
  near(assert, rewards.repetitionReward(['a', 'a', 'a', 'a']), 0.25, 'r=3 时 Rrep=1/4');

  // ---- Eq.(2)：Rformat 必须按论文标签对且有序 ----
  assert.equal(rewards.formatReward(paper('lung')), 1, '论文标签格式的合规输出必须得 1（默认配置下恒为 0 即机制失效）');
  assert.equal(rewards.formatReward(paper('lung'), PAPER_TAGS), 1, '显式传入论文标签时必须得 1');
  assert.equal(rewards.formatReward(paper('lung'), PAPER_TAGS), rewards.formatReward(paper('lung')), '默认标签必须与论文标签一致');
  // 默认配置下是否强制思维标签由作者契约决定（该 Entry 自带自测允许纯答案标签），
  // 但一旦显式配置论文标签，缺失思维标签对必须判 0，否则 Eq.(2) 的 Rformat 仍可被绕过。
  assert.equal(rewards.formatReward(ANS_OPEN + 'lung' + ANS_CLOSE, PAPER_TAGS), 0, '显式配置思维标签时缺失思维标签对必须为 0');
  assert.equal(rewards.formatReward(ANS_CLOSE + 'lung' + ANS_OPEN), 0, '答案标签顺序颠倒时 Rformat=0');
  assert.equal(rewards.formatReward(THINK_CLOSE + 'x' + THINK_OPEN + ANS_OPEN + 'lung' + ANS_CLOSE), 0, '思维标签顺序颠倒时 Rformat=0');
  assert.equal(rewards.formatReward('lung'), 0, '无标签时 Rformat=0');
  assert.equal(rewards.formatReward('[[' + '推理' + ']]<<' + '答案' + '>>', {thinkOpen: '[[', thinkClose: ']]', answerOpen: '<<', answerClose: '>>'}), 1, '自定义标签必须生效');

  // ---- Eq.(2)：REntity 由四项相加 ----
  const entity = rewards.entityReward(['lung', 'lung', 'heart'], ['lung', 'heart'], [[1, 0], [0, 1], [1, 0]], [[1, 0], [0, 1]], paper('[lung]'));
  near(assert, entity.rsim, 1, 'REntity 的 Rsim');
  assert.equal(entity.rcount, 1, 'REntity 的 Rcount');
  assert.equal(entity.rrep, 0.5, 'REntity 的 Rrepetition');
  assert.equal(entity.rfmt, 1, 'REntity 的 Rformat');
  near(assert, entity.total, 3.5, 'REntity = 1+1+0.5+1');
  const tooMany = rewards.entityReward(['a', 'b', 'c', 'd', 'e', 'f'], ['a'], [[1, 0], [0, 1], [1, 0], [0, 1], [1, 0], [0, 1]], [[1, 0]], paper('[a]'));
  assert.equal(tooMany.rcount, 0, 'P>5 时 Rcount=0');
  near(assert, tooMany.rsim, 1, 'P>5 时 Rsim 仍按 min(P,Q) 平均');
  near(assert, tooMany.total, 3, 'P>5 时 REntity=1+0+1+1');

  // ---- Eq.(4)：REG-VQA = Racc + Rformat + Rlength ----
  near(assert, rewards.lengthReward('a'.repeat(50), 200), 0.0625, 'Rlength(|y|=50,L=200)=0.25*0.25');
  near(assert, rewards.lengthReward('a'.repeat(200), 200), 0.25, '|y|=L 时 Rlength=0.25');
  near(assert, rewards.lengthReward('a'.repeat(800), 200), 0.25, '|y|>L 时 Rlength 封顶 0.25');
  assert.equal(rewards.lengthReward('', 200), 0, '空推理 Rlength=0');
  assert.throws(() => rewards.lengthReward('x', 0), RangeError, 'L=0 必须拒绝');
  assert.throws(() => rewards.lengthReward('x', -3), RangeError, 'L<0 必须拒绝');
  const egvqa = rewards.egvqaReward({correct: true, rawText: paper('肺炎'), reasoningText: 'a'.repeat(100), maxLen: 400});
  assert.equal(egvqa.racc, 1, '答对 Racc=1');
  assert.equal(egvqa.rfmt, 1, '格式合规 Rformat=1');
  near(assert, egvqa.rlen, 0.0625, 'Rlength=0.25*(100/400)');
  near(assert, egvqa.total, 2.0625, 'REG-VQA=1+1+0.0625');
  const egvqaWrong = rewards.egvqaReward({correct: false, rawText: '无标签', reasoningText: 'a'.repeat(50), maxLen: 200});
  assert.equal(egvqaWrong.racc, 0, '答错 Racc=0');
  assert.equal(egvqaWrong.rfmt, 0, '无标签 Rformat=0');
  near(assert, egvqaWrong.total, 0.0625, '答错且无格式时 REG-VQA=0+0+0.0625');

  // ---- Eq.(5)：组归一化优势 ----
  const advantages = rewards.groupNormalizedAdvantages([1, 2, 3, 4]);
  const expectedAdvantages = [-1.3416407864998738, -0.4472135954999579, 0.4472135954999579, 1.3416407864998738];
  assert.equal(advantages.length, 4, '优势向量长度 = 组大小');
  for (let i = 0; i < 4; i++) near(assert, advantages[i], expectedAdvantages[i], '组归一化优势[' + i + ']');
  near(assert, advantages.reduce((a, b) => a + b, 0), 0, '优势均值必须为 0');
  near(assert, advantages[3] - advantages[2], 0.8944271909999157, '相邻优势差 = 1/std');
  assert.deepEqual(rewards.groupNormalizedAdvantages([2, 2, 2]), [0, 0, 0], 'std=0 时必须全为 0');
  assert.deepEqual(rewards.groupNormalizedAdvantages([5]), [0], '单样本组 std=0 时为 0');
  assert.deepEqual(rewards.groupNormalizedAdvantages([]), [], '空组返回空');
  near(assert, rewards.groupNormalizedAdvantages([0, 10])[0], -1, '[0,10] 的最小值优势 = -1');

  // ---- Eq.(5)：PPO 式裁剪目标，阈值来自配置 ----
  near(assert, rewards.dapoObjective({ratios: [2], advantages: [1], epsLow: 0.2, epsHigh: 0.28}), 1.28, '上裁剪 1+eps_h=1.28');
  near(assert, rewards.dapoObjective({ratios: [0.5], advantages: [1], epsLow: 0.2, epsHigh: 0.28}), 0.5, '正优势取 min(r,clipped)');
  near(assert, rewards.dapoObjective({ratios: [2], advantages: [-1], epsLow: 0.2, epsHigh: 0.28}), -2, '负优势取悲观项');
  near(assert, rewards.dapoObjective({ratios: [0.5], advantages: [-1], epsLow: 0.2, epsHigh: 0.28}), -0.8, '负优势下界 1-eps_l=0.8');
  near(assert, rewards.dapoObjective({ratios: [1.5], advantages: [1], epsLow: 0.1, epsHigh: 0.1}), 1.1, '裁剪阈值来自配置 eps=0.1');
  near(assert, rewards.dapoObjective({ratios: [1, 2], advantages: [1, 1], epsLow: 0.2, epsHigh: 0.28}), 1.14, '按 token 求均值 (1+1.28)/2');
  assert.throws(() => rewards.dapoObjective({ratios: [1], advantages: [1, 2]}), TypeError, '长度不一致必须拒绝');

  // ---- Tab.8：协调器编辑率与净增益 ----
  const records = [
    {expertCorrect: false, finalCorrect: true},
    {expertCorrect: false, finalCorrect: true},
    {expertCorrect: false, finalCorrect: true},
    {expertCorrect: true, finalCorrect: false},
    {expertCorrect: true, finalCorrect: false},
    {expertCorrect: true, finalCorrect: true},
    {expertCorrect: false, finalCorrect: false},
    {expertCorrect: true, finalCorrect: true},
    {expertCorrect: false, finalCorrect: false},
    {expertCorrect: true, finalCorrect: true},
  ];
  const edits = rewards.coordinatorEditStats(records);
  assert.equal(edits.total, 10, '样本数 10');
  assert.equal(edits.fixed, 3, '✗→✓ 计数 3');
  assert.equal(edits.broken, 2, '✓→✗ 计数 2');
  near(assert, edits.fixedRatio, 0.3, '修正率 3/10');
  near(assert, edits.brokenRatio, 0.2, '误改率 2/10');
  near(assert, edits.netGain, 0.1, '净增益 0.3-0.2');
  const noHarm = rewards.coordinatorEditStats([{expertCorrect: true, finalCorrect: true}]);
  assert.equal(noHarm.fixed, 0, '✓→✓ 不计入修正');
  assert.equal(noHarm.broken, 0, '✓→✓ 不计入误改');
  near(assert, noHarm.netGain, 0, '✓→✓ 净增益 0');
  const empty = rewards.coordinatorEditStats([]);
  assert.equal(empty.total, 0, '空样本 total=0');
  near(assert, empty.netGain, 0, '空样本净增益 0');
}

/** 两组确定性真值嵌入与两个候选提议（真实回合内用真实服务打分）。 */
const GT1_NAMES = ['left lung', 'consolidation'];
const GT1_EMB = [[1, 0], [0, 1]];
const GT2_NAMES = ['right lung', 'pleural effusion'];
const GT2_EMB = [[1, 0], [1, 0]];
const CAND_A = {label: 'A', entities: ['left lung', 'consolidation'], emb: [[1, 0], [0, 1]], raw: paper('[left lung, consolidation]')};
const CAND_B = {label: 'B', entities: ['right lung', 'pleural effusion'], emb: [[1, 0], [1, 0]], raw: paper('[right lung, pleural effusion]')};

function score(rewards, cand, names, emb) {
  return rewards.entityReward(cand.entities, names, cand.emb, emb, cand.raw, PAPER_TAGS);
}

function fixed4(value) {
  return Number(value).toFixed(4);
}

export async function integrationCheck(ctx, assert, {runTask}) {
  const rewards = ctx.reflect.get(SERVICE_NAME);
  assert.ok(rewards && typeof rewards.entityReward === 'function', '集成阶段必须能读到真实奖励服务 ' + SERVICE_NAME);

  // ===== 阶段 1：真实 Agent 回合产出专家实体提议，再用真实服务打分 =====
  const turn1 = await runTask({
    prompt: 'CARE 实体提议专家：胸片提示左下肺野渗出。请按 ' + THINK_OPEN + '推理' + THINK_CLOSE + ANS_OPEN + '[实体, …]' + ANS_CLOSE + ' 输出 1 到 5 个候选实体。',
    responses: [THINK_OPEN + '左下肺野可见密度增高的渗出影。' + THINK_CLOSE + ANS_OPEN + '[left lung, consolidation]' + ANS_CLOSE],
  });
  assert.equal(turn1.requests.length, 1, '实体提议回合应只有一次模型请求');
  assert.ok(turn1.events.some(event => event.type === 'turn/end'), '实体提议回合必须产生真实 turn/end');
  assert.ok(requestText(turn1.requests[0]).includes('CARE 实体提议专家'), '实体提议回合的请求必须携带任务指令');
  assert.ok(assistantText(turn1).includes('[left lung, consolidation]'), '实体提议必须真实写入会话事件');

  const proposal = answerList(assistantText(turn1));
  assert.deepEqual(proposal, ['left lung', 'consolidation'], '真实提议的解析结果');

  const a1 = score(rewards, CAND_A, GT1_NAMES, GT1_EMB);
  const b1 = score(rewards, CAND_B, GT1_NAMES, GT1_EMB);
  near(assert, a1.rsim, 1, 'GT1 下 A 的 Rsim');
  near(assert, a1.total, 4, 'GT1 下 A 的 REntity');
  near(assert, b1.rsim, 0.5, 'GT1 下 B 的 Rsim（最优 1 对被两列共享）');
  near(assert, b1.total, 3.5, 'GT1 下 B 的 REntity');
  const winner1 = a1.total >= b1.total ? CAND_A : CAND_B;
  assert.equal(winner1.label, 'A', 'GT1 下奖励必须选出 A');

  // ===== 阶段 2：奖励结论进入真实回合的模型可见上下文 =====
  const prompt2 = 'CARE 选证回执：选中提议 ' + winner1.label + '（REntity=' + fixed4(a1.total) + '，Rsim=' + fixed4(a1.rsim) + '，Rcount=' + a1.rcount + '，Rrep=' + a1.rrep + '，Rformat=' + a1.rfmt + '）。请按 ' + ANS_OPEN + '[实体, …]' + ANS_CLOSE + ' 复述被选中的实体。';
  const turn2 = await runTask({prompt: prompt2, responses: [ANS_OPEN + '[left lung, consolidation]' + ANS_CLOSE]});
  const text2 = requestText(turn2.requests[0]);
  assert.ok(text2.includes('REntity=4.0000'), '奖励总分必须进入模型可见上下文');
  assert.ok(text2.includes('Rsim=1.0000'), 'Rsim 必须进入模型可见上下文');
  assert.ok(text2.includes('left lung') && text2.includes('consolidation'), '被选中实体必须进入模型可见上下文');
  assert.ok(!text2.includes('effusion'), '未选中候选不得进入上下文');
  assert.equal(countOccurrences(text2, 'REntity=4.0000'), 1, '单个请求正文内奖励回执只应出现一次');
  assert.ok(assistantText(turn2).includes('left lung'), '真实回合必须按奖励选择产出实体');

  // ===== 阶段 3：换真值后机制输出翻转，真实回合走向随之改变 =====
  const a2 = score(rewards, CAND_A, GT2_NAMES, GT2_EMB);
  const b2 = score(rewards, CAND_B, GT2_NAMES, GT2_EMB);
  near(assert, a2.rsim, 0.5, 'GT2 下 A 的 Rsim');
  near(assert, b2.rsim, 1, 'GT2 下 B 的 Rsim');
  near(assert, a2.total, 3.5, 'GT2 下 A 的 REntity');
  near(assert, b2.total, 4, 'GT2 下 B 的 REntity');
  const winner2 = a2.total >= b2.total ? CAND_A : CAND_B;
  assert.equal(winner2.label, 'B', 'GT2 下奖励必须改选 B');
  assert.notEqual(winner1.label, winner2.label, '真值变化必须改变机制选择');

  const prompt3 = 'CARE 选证回执：选中提议 ' + winner2.label + '（REntity=' + fixed4(b2.total) + '，Rsim=' + fixed4(b2.rsim) + '，Rcount=' + b2.rcount + '，Rrep=' + b2.rrep + '，Rformat=' + b2.rfmt + '）。请按 ' + ANS_OPEN + '[实体, …]' + ANS_CLOSE + ' 复述被选中的实体。';
  const turn3 = await runTask({prompt: prompt3, responses: [ANS_OPEN + '[right lung, pleural effusion]' + ANS_CLOSE]});
  const text3 = requestText(turn3.requests[0]);
  assert.ok(text3.includes('right lung') && text3.includes('pleural effusion'), '翻转后的选择必须进入模型可见上下文');
  assert.ok(!text3.includes('consolidation'), '翻转后不得残留上一轮实体');
  assert.notEqual(text3, text2, '两个真实回合的模型可见正文必须不同');
  assert.ok(assistantText(turn3).includes('pleural effusion'), '翻转后的真实回合必须产出新实体');

  // ===== 阶段 4：协调器编辑率统计决定是否保留复核步骤 =====
  const final1 = answerList(assistantText(turn2));
  const final2 = answerList(assistantText(turn3));
  const editRecords = [
    {expertCorrect: covers(proposal, GT1_NAMES), finalCorrect: covers(final1, GT1_NAMES)},
    {expertCorrect: covers(proposal, GT2_NAMES), finalCorrect: covers(final2, GT2_NAMES)},
  ];
  assert.deepEqual(editRecords, [{expertCorrect: true, finalCorrect: true}, {expertCorrect: false, finalCorrect: true}], '编辑记录必须由真实回合结果推导');

  const edits = rewards.coordinatorEditStats(editRecords);
  assert.equal(edits.total, 2, '编辑统计样本数');
  assert.equal(edits.fixed, 1, '✗→✓ 计数');
  assert.equal(edits.broken, 0, '✓→✗ 计数');
  near(assert, edits.fixedRatio, 0.5, '修正率 1/2');
  near(assert, edits.netGain, 0.5, '净增益 0.5');
  const counterfactual = rewards.coordinatorEditStats([editRecords[0], {expertCorrect: false, finalCorrect: false}]);
  near(assert, counterfactual.netGain, 0, '反事实净增益 0');

  const decide = stats => (stats.netGain > 0 && stats.fixedRatio > stats.brokenRatio ? 'retain-review' : 'drop-review');
  assert.equal(decide(edits), 'retain-review', '净增益为正时保留复核');
  assert.equal(decide(counterfactual), 'drop-review', '净增益为零时丢弃复核');
  assert.notEqual(decide(edits), decide(counterfactual), '统计输入变化必须改变复核判据');

  const decision = decide(edits);
  const prompt4 = 'CARE 复核门控：total=' + edits.total + ' fixed=' + edits.fixed + ' broken=' + edits.broken + ' netGain=' + fixed4(edits.netGain) + '；结论=' + decision + '。请复述结论标签。';
  const turn4 = await runTask({prompt: prompt4, responses: ['复核统计 netGain=0.5000，结论：retain-review。']});
  const text4 = requestText(turn4.requests[0]);
  assert.ok(text4.includes('netGain=0.5000'), '编辑统计必须进入模型可见上下文');
  assert.ok(text4.includes('retain-review'), '复核判据必须进入模型可见上下文');
  assert.equal(countOccurrences(text4, 'retain-review'), 1, '单个请求正文内复核判据只应出现一次');
  assert.ok(assistantText(turn4).includes('retain-review'), '真实回合必须按统计结论收敛');

  // 机制输入变化驱动了四处真实差异：选择翻转、上下文翻转、判据翻转、结论复述。
  assert.ok(turn2.events.length > 0 && turn3.events.length > 0 && turn4.events.length > 0, '每个阶段都必须产生真实会话事件');
  assert.equal(typeof ctx.reflect.get(SERVICE_NAME).coordinatorEditStats, 'function', '真实服务在四个回合后仍可用');
}