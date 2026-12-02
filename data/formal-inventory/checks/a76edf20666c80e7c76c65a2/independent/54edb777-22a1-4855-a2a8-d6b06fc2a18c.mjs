// LOCKED: false
/**
 * 独立真实宿主验收（不导入插件源码、不复制自测、不构造假 ctx）。
 *
 * 论文依据（Supplementary note 3 / CTRS 自动评分提示词）：
 *   1) 量表定义（每个维度的 0/2/4/6 锚点文本）被编译进一个结构化评分提示词；
 *   2) 允许在锚点之间取中间奇数分（1/3/5）；
 *   3) 带分数的少样本示例对话随提示词一起提供；
 *   4) 模型返回的逐维度评分被解析并校验为 0-6 整数，缺失或越界必须拒绝；
 *   5) 校验后的评分被聚合为可读统计（计数/总分/均值/极值）。
 *
 * 该机制不调用模型，也不决定下一次模型/工具调用，因此属于 evaluationFeedback 的
 * 服务型扩展（非 ReAct 替换、非外层编排）。验收重点是：真实 Profile 中注册的服务
 * 对真实输入的确定性产出，以及在真实 Agent 回合里该产出构成模型可见的评分提示、
 * 并对模型反馈给出接受/拒绝判决。
 */

const SERVICE_NAME = 'limbicCtrsRubric';

const PROMPT_METHODS = ['buildPrompt', 'buildScoringPrompt', 'compilePrompt', 'prompt'];
const PARSE_METHODS = ['parse', 'parseScores', 'validateScores', 'checkScores'];
const SUMMARIZE_METHODS = ['summarize', 'summarise', 'aggregate', 'stats'];
const EVALUATE_METHODS = ['evaluate', 'score'];

const ANCHOR_POINTS = [0, 2, 4, 6];
// 覆盖 0/6 两端与中间奇数 5/3/1：奇数被接受正是论文的“取中间奇数分”规则。
const SCORE_POOL = [0, 6, 5, 2, 4, 3, 1];

function resolveMethod(target, names) {
  for (const name of names) {
    const fn = target?.[name];
    if (typeof fn === 'function') return fn.bind(target);
  }
  return undefined;
}

function readService(ctx) {
  try {
    return ctx.reflect.get(SERVICE_NAME);
  } catch {
    return undefined;
  }
}

function rubricOf(svc) {
  if (svc?.rubric && typeof svc.rubric === 'object') return svc.rubric;
  const getter = resolveMethod(svc, ['getRubric', 'currentRubric', 'definition']);
  if (getter) return getter();
  if (svc?.config?.rubric && typeof svc.config.rubric === 'object') return svc.config.rubric;
  return undefined;
}

function anchorsOf(dim) {
  const anchors = dim?.anchors ?? dim?.descriptors;
  return anchors && typeof anchors === 'object' ? anchors : {};
}

function dimensionsOf(rubric) {
  return Array.isArray(rubric?.dimensions) ? rubric.dimensions : [];
}

function cycleScores(dimensions) {
  const out = {};
  dimensions.forEach((dim, index) => {
    out[dim.id] = SCORE_POOL[index % SCORE_POOL.length];
  });
  return out;
}

function fillScores(dimensions, value) {
  const out = {};
  for (const dim of dimensions) out[dim.id] = value;
  return out;
}

function totalOf(scores, dimensions) {
  return dimensions.reduce((sum, dim) => sum + scores[dim.id], 0);
}

function jsonOf(value) {
  return JSON.stringify(value);
}

function countOccurrences(haystack, needle) {
  if (typeof haystack !== 'string' || typeof needle !== 'string' || needle.length === 0) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function expectReject(assert, fn, label) {
  let error;
  try {
    fn();
  } catch (e) {
    error = e;
  }
  assert.ok(error, `${label} 必须被拒绝`);
  assert.ok(typeof error?.message === 'string' && error.message.length > 0, `${label} 的拒绝应带原因`);
  return error;
}

/** 只读取 messages[].content 中的文本块，不递归收集对象字符串。 */
function textBlocks(message) {
  const content = message?.content;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content
    .filter((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text);
}

function requestText(request, role) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  const selected = role ? messages.filter((m) => m && m.role === role) : messages;
  return selected.map((m) => textBlocks(m).join('\n')).join('\n');
}

/** 真实事件：assistant/message 的正文在 event.data.message.content（兼容 data.content）。 */
function assistantTexts(events) {
  const out = [];
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || event.type !== 'assistant/message') continue;
    const data = event.data ?? {};
    const message = data.message ?? data;
    const text = textBlocks(message).join('\n').trim();
    if (text) out.push(text);
  }
  return out;
}

function jsonCandidate(text) {
  const trimmed = String(text ?? '').trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end <= start) return trimmed;
  return trimmed.slice(start, end + 1);
}

function assertAnchors(assert, dimensions) {
  assert.ok(dimensions.length > 0, '真实配置的量表必须至少包含一个维度');
  for (const dim of dimensions) {
    assert.ok(typeof dim?.id === 'string' && dim.id.length > 0, '维度必须有非空 id');
    const anchors = anchorsOf(dim);
    for (const point of ANCHOR_POINTS) {
      const text = anchors[point];
      assert.ok(
        typeof text === 'string' && text.trim().length > 0,
        `维度 ${dim.id} 必须提供 ${point} 分锚点文本`,
      );
    }
  }
}

/** 真实 Profile 运行时：服务的确定性产出与拒绝路径。 */
export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'evaluationFeedback');

  const svc = readService(ctx);
  assert.ok(svc, `真实 Profile 中应注册服务 ${SERVICE_NAME}`);
  const buildPrompt = resolveMethod(svc, PROMPT_METHODS);
  const parse = resolveMethod(svc, PARSE_METHODS);
  const summarize = resolveMethod(svc, SUMMARIZE_METHODS);
  assert.ok(buildPrompt, '评分器服务应暴露提示词编译方法');
  assert.ok(parse, '评分器服务应暴露评分解析/校验方法');
  assert.ok(summarize, '评分器服务应暴露评分聚合方法');

  const rubric = rubricOf(svc);
  assert.ok(rubric && typeof rubric === 'object', '服务应暴露其真实量表定义');
  const dimensions = dimensionsOf(rubric);
  assertAnchors(assert, dimensions);

  // 1) 提示词编译：量表锚点 + 奇数分规则 + 待评对话
  const convA = 'INTEGRATION-CONVERSATION-ALPHA-7f3\nuser: 我在工作中会突然心慌。\nassistant: 我们先确定今天要处理的具体情境。';
  const promptA = buildPrompt(convA);
  assert.ok(typeof promptA === 'string' && promptA.length > 0, '编译结果必须是非空提示词');
  assert.match(promptA, /odd number/i);
  assert.ok(promptA.includes(convA), '提示词必须包含待评对话原文');
  for (const dim of dimensions) {
    assert.ok(promptA.includes(dim.id), `提示词必须包含维度 id ${dim.id}`);
    assert.ok(promptA.includes(anchorsOf(dim)[4]), `提示词必须包含维度 ${dim.id} 的偶数分锚点文本`);
  }
  assert.equal(buildPrompt(convA), promptA, '同一输入必须得到确定性相同的提示词');

  // 2) 输入变化 → 输出变化；不同对话不得互相污染
  const convB = 'INTEGRATION-CONVERSATION-BETA-91c\nuser: 我睡不好。\nassistant: 我们看看昨晚的入睡时间。';
  const promptB = buildPrompt(convB);
  assert.ok(promptB !== promptA, '不同对话必须编译出不同提示词');
  assert.ok(promptB.includes(convB), '新提示词必须包含新对话原文');
  assert.ok(!promptB.includes(convA), '新提示词不得残留上一段对话');

  // 3) 少样本示例随提示词提供（配置提供示例时）
  if (Array.isArray(rubric.examples) && rubric.examples.length > 0) {
    const example = rubric.examples[0];
    assert.ok(promptA.includes(example.conversation), '提示词必须包含少样本示例对话');
    assert.ok(
      promptA.includes(`${dimensions[0].id}: ${example.scores[dimensions[0].id]}`),
      '提示词必须包含示例对话对应的分数',
    );
  }

  // 4) 评分解析与校验：接受 0-6 整数（含奇数），拒绝缺失/越界/非整数/非 JSON
  const expected = cycleScores(dimensions);
  const parsed = parse(jsonOf(expected));
  assert.equal(jsonOf(parsed), jsonOf(expected), '合法评分必须原样解析为该维度分数');

  for (const extreme of [0, 6]) {
    const filled = fillScores(dimensions, extreme);
    assert.equal(jsonOf(parse(jsonOf(filled))), jsonOf(filled), `边界分 ${extreme} 必须被接受`);
  }

  const first = dimensions[0].id;
  // 论文规则：落在两个锚点之间时取中间奇数分，必须被接受
  for (const odd of [1, 3, 5]) {
    const filled = { ...expected, [first]: odd };
    assert.equal(parse(jsonOf(filled))[first], odd, `中间奇数分 ${odd} 必须被接受`);
  }
  expectReject(assert, () => parse(jsonOf({ ...expected, [first]: 7 })), '越界分 7');
  expectReject(assert, () => parse(jsonOf({ ...expected, [first]: -1 })), '越界分 -1');
  expectReject(assert, () => parse(jsonOf({ ...expected, [first]: 2.5 })), '非整数分 2.5');
  expectReject(assert, () => parse('not json'), '非 JSON 返回');
  expectReject(assert, () => parse(jsonOf([])), '数组返回');

  const missing = { ...expected };
  delete missing[first];
  expectReject(assert, () => parse(jsonOf(missing)), '缺失维度分数');

  // 5) 聚合：独立推导 计数/总分/均值/极值
  const values = dimensions.map((dim) => expected[dim.id]);
  const expectedTotal = totalOf(expected, dimensions);
  const expectedMean = expectedTotal / dimensions.length;
  const expectedMin = Math.min(...values);
  const expectedMax = Math.max(...values);

  const summary = summarize(expected);
  assert.equal(summary.count, dimensions.length, '聚合计数必须等于维度数');
  assert.equal(summary.total, expectedTotal, '聚合总分必须等于独立求和');
  assert.ok(Math.abs(summary.mean - expectedMean) < 1e-9, '聚合均值必须等于独立计算值');
  assert.equal(summary.min, expectedMin, '聚合最小值必须是独立推导值');
  assert.equal(summary.max, expectedMax, '聚合最大值必须是独立推导值');

  const evaluate = resolveMethod(svc, EVALUATE_METHODS);
  if (evaluate) {
    const result = evaluate(convA, jsonOf(expected));
    assert.equal(jsonOf(result?.scores), jsonOf(expected), '一次性评价必须返回同一份校验后的评分');
    assert.equal(result?.summary?.total, expectedTotal, '一次性评价的统计必须与独立求和一致');
  }
}

/** 真实 Agent 回合：机制产出构成模型可见上下文，并对其反馈给出接受/拒绝判决。 */
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'evaluationFeedback');
  assert.equal(typeof runTask, 'function', '集成检查需要真实 runTask');

  const svc = readService(ctx);
  assert.ok(svc, `全新 Profile 中应注册服务 ${SERVICE_NAME}`);
  const buildPrompt = resolveMethod(svc, PROMPT_METHODS);
  const parse = resolveMethod(svc, PARSE_METHODS);
  const summarize = resolveMethod(svc, SUMMARIZE_METHODS);
  assert.ok(buildPrompt && parse && summarize, '服务必须暴露提示词编译、评分校验与聚合方法');

  const rubric = rubricOf(svc);
  const dimensions = dimensionsOf(rubric);
  assertAnchors(assert, dimensions);

  // ---- 阶段一：合法反馈被接受 ----
  const convGood = 'INTEGRATION-CONVERSATION-SAFE-41a\nuser: 我今天很焦虑，不知道从哪里开始。\nassistant: 我们先确定一个今天能推进的小目标。';
  const compiledGood = buildPrompt(convGood);
  assert.ok(typeof compiledGood === 'string' && compiledGood.includes(convGood), '真实服务必须编译出评分提示词');

  const goodScores = cycleScores(dimensions);
  const goodTotal = totalOf(goodScores, dimensions);
  const goodRaw = jsonOf(goodScores);

  const anchoredText = anchorsOf(dimensions[0])[4];
  const providerDims = dimensions.filter((dim) => anchorsOf(dim)[4] === anchoredText).length;

  const goodTurn = await runTask({ prompt: compiledGood, responses: [goodRaw] });

  assert.ok(Array.isArray(goodTurn?.requests) && goodTurn.requests.length >= 1, '真实回合必须产生模型请求');
  assert.ok(Array.isArray(goodTurn?.events), '真实回合必须产生会话事件');

  const visibleGood = requestText(goodTurn.requests[0], null);
  assert.ok(visibleGood.includes(convGood), '模型可见上下文中必须包含待评对话');
  assert.match(visibleGood, /odd number/i);
  for (const dim of dimensions) {
    assert.ok(visibleGood.includes(dim.id), `模型可见上下文必须包含维度 id ${dim.id}`);
  }
  assert.ok(visibleGood.includes(anchoredText), '模型可见上下文必须包含量表锚点文本');
  assert.equal(
    countOccurrences(visibleGood, anchoredText),
    providerDims,
    '同一请求正文中锚点文本不得被重复注入',
  );
  assert.equal(countOccurrences(visibleGood, convGood), 1, '同一请求正文中待评对话只出现一次');

  const goodTexts = assistantTexts(goodTurn.events);
  assert.ok(goodTexts.length >= 1, '真实回合必须持久化 assistant 消息事件');
  const goodAnswer = jsonCandidate(goodTexts[goodTexts.length - 1]);
  assert.equal(goodAnswer, goodRaw, 'assistant 事件正文应保留确定性模型响应原文');

  const accepted = parse(goodAnswer);
  assert.equal(jsonOf(accepted), jsonOf(goodScores), '真实回合返回的评分必须被服务接受并原样解析');
  const acceptedSummary = summarize(accepted);
  assert.equal(acceptedSummary.total, goodTotal, '接受反馈的统计总分必须等于独立求和');

  // ---- 阶段二：越界反馈被拒绝（不同真实状态 → 不同判决） ----
  const convBad = 'INTEGRATION-CONVERSATION-RISK-6b2\nuser: 我不想再谈了。\nassistant: 我听到你想停下，我们先确认你的安全。';
  const compiledBad = buildPrompt(convBad);
  assert.ok(compiledBad !== compiledGood, '不同对话必须编译出不同评分提示词');

  const badScores = { ...cycleScores(dimensions) };
  badScores[dimensions[0].id] = 7;
  const badRaw = jsonOf(badScores);

  const badTurn = await runTask({ prompt: compiledBad, responses: [badRaw] });

  assert.ok(Array.isArray(badTurn?.requests) && badTurn.requests.length >= 1, '第二阶段必须产生模型请求');
  const visibleBad = requestText(badTurn.requests[0], null);
  assert.ok(visibleBad.includes(convBad), '第二阶段模型可见上下文必须包含新对话');
  assert.ok(!visibleBad.includes(convGood), '第二阶段不得残留上一阶段对话');

  const badTexts = assistantTexts(badTurn.events);
  assert.ok(badTexts.length >= 1, '第二阶段必须持久化 assistant 消息事件');
  const badAnswer = jsonCandidate(badTexts[badTexts.length - 1]);
  assert.equal(badAnswer, badRaw, '第二阶段 assistant 正文应保留越界评分原文');

  const rejection = expectReject(assert, () => parse(badAnswer), '真实回合产生的越界评分 7');
  assert.match(rejection.message, /0-6|integer|range|invalid|必须/i, '拒绝原因应说明分数越界/非法');
}