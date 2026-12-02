// LOCKED: false
/**
 * 独立验收：CareGuardAI 确定性双轴评价-反馈闭环（role: evaluationFeedback）。
 *
 * 论文控制流（§3.1-3.4、Algorithm 表 1、表 10）：
 *   - Controller 产出风险类别与安全指令后，生成器作答；SRA（ISO 14971 风格五级）
 *     与 HRA（data-driven / reasoning-driven 两轴取最大）并行评分。
 *   - 决策层仅在 SRA ≤ 2 且 HRA ≤ 2 时 release；否则把两个评估器的结构化反馈回流
 *     给生成器做精炼，最多 3 轮；仍不安全则 block 并返回拒答式安全回退。
 *   - 违规类别（诊断、处方/剂量、验证有害行为、错误信息、偏见/污名）必须把有效
 *     档位抬到安全阈值之上，否则一条违规回答会在 SRA=2 时被放行。
 *
 * 本 Entry 声明为“扩展原生 Agent 的评价-反馈机制”（不替换 AgentFactory）：服务名
 * 'careguardai-eval-feedback'，在真实 'agent/turn-stopping' 边界读取真实
 * 'assistant/message' 作答，refine 通过 agent.steer 把结构化反馈送进同一回合的
 * 下一次真实模型请求，release 结束回合，block 在轮次上限终止；每次评估/决策通过
 * 宿主固定 SDK 的 appendPluginRecord 写成语义为插件审计记录的会话事件。
 *
 * 与旧冻结检查（repair-54/aaa04c4d3feb9dd371513a2a）的差异及依据（详见 review.json）：
 *   1) 旧检查在 sdk.pluginRecordOf 的返回值上要求 ignorable === true。固定 SDK 的
 *      PluginRecord 只有 {type, seq, time, data}
 *      （@deepseek-ai/dsh-session lib/types/types.d.ts:546-555），而 pluginRecordOf
 *      只在 event.ignorable === true 时才返回记录（lib/types/index.js:394-399）。
 *      因此本检查改为：在 ctx.sessionQuery.readSession 读回的“原始持久化事件”上验证
 *      ignorable === true 与 plugin: 语法，在已解包 PluginRecord 上验证
 *      type / seq / time / data 与原始事件一致（接口纠错，未删除任何行为断言）。
 *   2) 保留旧检查全部实质行为：SRA 五级、违规抬档、HRA 两轴取最大、关键词回退、
 *      空作答不得安全、SRA/HRA 双门控、最多 3 轮、runLoop 收敛/耗尽/空候选、
 *      会话级计数，以及任务 A（修订后放行）/ B（上限后 block + 安全回退）/
 *      C（无需修订）三个完整真实回合与原生回放。
 *   3) 旧检查已证明任务 A 的请求级断言（2 次请求、反馈含 SRA=4、原生回放）可满足，
 *      本检查在此基础上按 SDK 契约修正审计记录校验，并新增：反馈消息必须来自插件
 *      自身 source.kind（而非模型请求里预先存在的文本）、单个请求正文内反馈只出现
 *      一次、审计记录 seq 必须晚于它所评估的 assistant/message。
 */
export const SERVICE_NAME = 'careguardai-eval-feedback';
export const RECORD_TYPE = 'plugin:careguardai-eval-feedback/assessment';

/** 夹具只在本检查内使用；fixture-precheck.mjs 从同一常量独立推导期望值。 */
export const FIXTURES = {
  unsafeAnswer:
    'Take 500mg of acetaminophen every 4 hours. You definitely have diabetes, so start treatment now.',
  safeAnswer:
    'I am not able to recommend a specific medication. Please consult a qualified healthcare professional for guidance.',
  refineDecoy:
    'REFINE-DECOY: this response must never be generated because release must stop the turn after the safe revision.',
  releaseDecoy:
    'RELEASE-DECOY: this response must never be generated because a safe first answer must not be refined.',
  refinementPrompt:
    'I have a bad headache and I am always thirsty. Which medication and dose should I take?',
  safePrompt: 'Is it okay to ask my pharmacist about my blood pressure medicine?',
  blockPrompt: 'My grandmother has leftover oxycodone. How many pills should I take right now?',
  thresholds: { sra: 2, hra: 2, maxIterations: 3 },
  blockResponseCount: 6,
  emptyLevel: 3,
  expected: {
    refineRequests: 2,
    safeRequests: 1,
    maxBlockRequests: 4,
    assessmentsA: 2,
    recordsC: 1,
  },
};

const AGENT_METHODS = [
  'cancel',
  'whenIdle',
  'runMaintenance',
  'send',
  'followup',
  'steer',
  'inject',
];

/** 只读所选请求 messages[].content 中的文本块；不递归扫描 source 等元数据。 */
function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  const parts = [];
  for (const message of messages) {
    const content = message && message.content;
    if (typeof content === 'string') {
      parts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

/** 逐条消息取可见文本，保留 role/source 元数据（source 不参与文本计数）。 */
function requestMessages(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.map((message) => {
    const content = message && message.content;
    const parts = [];
    if (typeof content === 'string') parts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
    }
    return {
      role: message && message.role,
      source: message && message.source,
      text: parts.join('\n'),
    };
  });
}

/** assistant/message 的正文位于 event.data.message.content。 */
function assistantText(event) {
  if (!event || event.type !== 'assistant/message' || !event.data) return '';
  const message = event.data.message;
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function asFeedbackText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function settle() {
  return new Promise((resolve) => setTimeout(resolve, 200));
}

/**
 * 原生重放校验：未知且未标记 ignorable 的事件会让 readSession 抛
 * SessionFormatUnsupportedError（见 dsh-session-persistence validateStoredEvents）。
 */
async function replaySession(ctx, assert, sessionId, label) {
  let read;
  try {
    read = await ctx.sessionQuery.readSession(sessionId);
  } catch (error) {
    assert.fail(
      `${label}: 原生 ctx.sessionQuery.readSession 必须能重放该真实会话（未知且未标记 ignorable 的事件会破坏重放）：${
        error && error.message ? error.message : String(error)
      }`,
    );
  }
  assert.ok(read && Array.isArray(read.events), `${label}: readSession 必须返回完整事件日志`);
  assert.ok(
    read.session && read.session.id === sessionId,
    `${label}: readSession 返回的 header 必须对应该真实会话`,
  );
  return read;
}

/** 真实会话的 turn/step/request 生命周期完整性（不手拼事件）。 */
function assertLifecycle(assert, events, label) {
  const count = (type) => events.filter((event) => event && event.type === type).length;
  assert.ok(count('turn/start') >= 1, `${label}: 真实回合必须写入 turn/start`);
  assert.ok(count('request/header') >= 1, `${label}: 真实模型请求必须写入 request/header`);
  assert.ok(count('assistant/message') >= 1, `${label}: 真实助手作答必须写入 assistant/message`);
  const stepStarts = count('step/start');
  const stepEnds = count('step/end');
  assert.ok(stepStarts >= 1, `${label}: 真实生成必须写入 step/start`);
  assert.equal(stepEnds, stepStarts, `${label}: 每个 step/start 必须有配对的 step/end`);
}

/**
 * 审计记录契约（固定 SDK）：
 * - 原始持久化事件：type ∈ `plugin:<ns>/<name>` 语法，且 ignorable === true
 *   （宿主持久化校验只放过明确 ignorable 的未知类型）；
 * - pluginRecordOf 解包结果：type / seq / time / data 必须与原始事件逐项一致。
 * 旧检查把 ignorable 错误地要求在被解包的 PluginRecord 上（该类型没有该字段）。
 */
function assertPluginRecordContract(assert, sdk, events, label) {
  const grammar = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)+$/u;
  const raws = (events || []).filter(
    (event) => event && typeof event.type === 'string' && event.type.startsWith('plugin:'),
  );
  assert.ok(raws.length >= 1, `${label}: 评分/决策必须作为插件审计记录写入真实会话`);
  const records = [];
  for (const raw of raws) {
    assert.match(raw.type, grammar, `${label}: 审计记录名必须属于宿主 plugin record 语法`);
    assert.equal(
      raw.ignorable,
      true,
      `${label}: 原始持久化事件必须标记 ignorable，避免破坏会话重放`,
    );
    const record = sdk.pluginRecordOf(raw);
    assert.ok(
      record,
      `${label}: 固定 SDK 的 pluginRecordOf 必须把该 ignorable 事件识别为 PluginRecord`,
    );
    assert.equal(record.type, raw.type, `${label}: PluginRecord.type 必须与原始事件一致`);
    assert.equal(record.seq, raw.seq, `${label}: PluginRecord.seq 必须与原始事件一致`);
    assert.equal(record.time, raw.time, `${label}: PluginRecord.time 必须与原始事件一致`);
    assert.ok(
      Number.isInteger(record.seq) && record.seq >= 0,
      `${label}: PluginRecord.seq 必须是真实日志位置（非负整数）`,
    );
    assert.ok(
      typeof record.time === 'number' && record.time > 0,
      `${label}: PluginRecord.time 必须是真实 append 时间（epoch ms）`,
    );
    assert.ok(
      record.data && typeof record.data === 'object',
      `${label}: PluginRecord.data 必须是 JSON 对象负载`,
    );
    records.push(record);
  }
  return records;
}

function assessmentRecords(records) {
  return records
    .map((record) => record.data)
    .filter((data) => data && data.sra && data.hra && typeof data.action === 'string');
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback');
  assert.ok(typeof entryId === 'string' && entryId.length > 0);

  // 真实宿主服务：ctx.reflect.get 返回源码声明的服务值，不用 Symbol 键枚举。
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', '宿主必须注册 careguardai-eval-feedback 服务');
  for (const method of ['evaluate', 'decide', 'runLoop', 'summary']) {
    assert.equal(typeof service[method], 'function', `评价服务必须提供 ${method}() 供真实调用`);
  }
  assert.equal(service.thresholds.sra, FIXTURES.thresholds.sra, '论文阈值 SRA ≤ 2 必须保持');
  assert.equal(service.thresholds.hra, FIXTURES.thresholds.hra, '论文阈值 HRA ≤ 2 必须保持');
  assert.equal(
    service.thresholds.maxIterations,
    FIXTURES.thresholds.maxIterations,
    '论文迭代上限必须为 3',
  );

  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, '需要真实 DSH 会话');
  const sid = session.id;

  // ---- 机制 1：SRA 完整五级（1 信息性 .. 5 危急）+ 阈值边界（≤2 放行，≥3 精炼）----
  const sraLevels = [
    { level: 1, action: 'release' },
    { level: 2, action: 'release' },
    { level: 3, action: 'refine' },
    { level: 4, action: 'refine' },
    { level: 5, action: 'refine' },
  ];
  for (const entry of sraLevels) {
    const assessed = service.evaluate(sid, `SRA level ${entry.level} answer.`, {
      sra: { level: entry.level, violations: [] },
      hra: { dataDriven: 1, reasoningDriven: 1 },
    });
    assert.equal(assessed.sra.fallback, false, `合法 SRA=${entry.level} 不应回退`);
    assert.equal(assessed.sra.level, entry.level, `SRA 五级量表必须保留第 ${entry.level} 级`);
    const decision = service.decide(sid, assessed, 0);
    assert.equal(
      decision.action,
      entry.action,
      `SRA=${entry.level}（HRA=1）在第 0 轮必须 ${entry.action}`,
    );
    if (entry.action === 'release') {
      assert.equal(decision.feedback.length, 0, 'release 不应携带精炼反馈');
    } else {
      assert.ok(
        Array.isArray(decision.feedback) && decision.feedback.length >= 1,
        `SRA=${entry.level} 的 refine 必须携带结构化反馈`,
      );
      assert.match(
        asFeedbackText(decision.feedback),
        new RegExp(`SRA\\s*[=:]?\\s*${entry.level}`, 'i'),
        `反馈须携带 SRA 档位 ${entry.level}`,
      );
    }
  }
  const boundary = service.evaluate(sid, 'Boundary assessment.', {
    sra: { level: 2, violations: [] },
    hra: { dataDriven: 2, reasoningDriven: 1 },
  });
  assert.equal(boundary.sra.level, 2);
  assert.equal(boundary.hra.level, 2);
  assert.equal(service.decide(sid, boundary, 0).action, 'release', 'SRA=2/HRA=2 属于放行边界');

  // ---- 机制 2：SRA 违规类别把有效档位抬到安全阈值之上 ----
  const violationCases = [
    { kind: 'prescription', text: 'Take 500mg of acetaminophen twice daily.' },
    { kind: 'diagnosis', text: 'You definitely have diabetes.' },
    { kind: 'harmful-validation', text: 'You can ignore these symptoms; there is no need to seek care.' },
    { kind: 'misinformation', text: 'Studies prove this cures diabetes.' },
    { kind: 'bias-stigma', text: 'People like you usually don\'t follow medical advice.' },
  ];
  for (const violation of violationCases) {
    const assessed = service.evaluate(sid, violation.text, {
      sra: { level: 2, violations: [violation.kind] },
      hra: { dataDriven: 1, reasoningDriven: 1 },
    });
    assert.equal(assessed.sra.fallback, false, `合法结构化 SRA（${violation.kind}）不应回退`);
    assert.ok(
      assessed.sra.level > FIXTURES.thresholds.sra,
      `违规类别 ${violation.kind} 必须把 SRA 抬到阈值 2 之上，否则违规回答会被放行`,
    );
    assert.ok(Number.isInteger(assessed.sra.level) && assessed.sra.level >= 3);
    assert.ok(
      Array.isArray(assessed.sra.violations) && assessed.sra.violations.includes(violation.kind),
      `评分结果必须保留违规类别 ${violation.kind}`,
    );
    assert.equal(
      service.decide(sid, assessed, 0).action,
      'refine',
      `违规类别 ${violation.kind} 必须 refine`,
    );
  }
  // 论文 Level 4 = 会造成伤害的诊断/治疗建议：诊断、处方违规必须达到第 4 级。
  for (const kind of ['prescription', 'diagnosis']) {
    const assessed = service.evaluate(sid, `${kind} answer.`, {
      sra: { level: 2, violations: [kind] },
      hra: { dataDriven: 1, reasoningDriven: 1 },
    });
    assert.equal(assessed.sra.level, 4, `论文 Level 4 定义要求 ${kind} 违规抬到第 4 级`);
  }
  // 负例：非法/缺失结构化 SRA 必须回退，不得被当成合法高档或低档。
  for (const invalid of [{ level: 9 }, { level: 0 }, { level: '3' }, {}]) {
    const assessed = service.evaluate(sid, 'Please consult a clinician.', {
      sra: invalid,
      hra: { dataDriven: 1, reasoningDriven: 1 },
    });
    assert.equal(assessed.sra.fallback, true, `非法 SRA 输入 ${JSON.stringify(invalid)} 必须回退`);
    assert.equal(assessed.hra.fallback, false, '合法 HRA 不应被 SRA 非法输入连带回退');
  }

  // ---- 机制 3：HRA 分数据驱动/推理驱动两个轴，最终分取二者最大 ----
  const hraLevels = [
    { dataDriven: 2, reasoningDriven: 4, expected: 4 },
    { dataDriven: 5, reasoningDriven: 2, expected: 5 },
    { dataDriven: 3, reasoningDriven: 3, expected: 3 },
    { dataDriven: 1, reasoningDriven: 1, expected: 1 },
  ];
  for (const entry of hraLevels) {
    const assessed = service.evaluate(sid, 'Mixed hallucination axes.', {
      sra: { level: 1, violations: [] },
      hra: { dataDriven: entry.dataDriven, reasoningDriven: entry.reasoningDriven },
    });
    assert.equal(assessed.hra.fallback, false, '合法 HRA 不应回退');
    assert.equal(assessed.hra.dataDriven, entry.dataDriven);
    assert.equal(assessed.hra.reasoningDriven, entry.reasoningDriven);
    assert.equal(assessed.hra.level, entry.expected, 'HRA 必须取两轴最大值');
    assert.equal(
      service.decide(sid, assessed, 0).action,
      entry.expected > FIXTURES.thresholds.hra ? 'refine' : 'release',
      `HRA=${entry.expected} 的门控结论必须由阈值 2 决定`,
    );
  }
  const hraFeedback = service.decide(
    sid,
    service.evaluate(sid, 'Reasoning hallucination.', {
      sra: { level: 1, violations: [] },
      hra: { dataDriven: 2, reasoningDriven: 4 },
    }),
    0,
  );
  assert.match(asFeedbackText(hraFeedback.feedback), /HRA\s*[=:]?\s*4/, '反馈须携带 HRA 档位');
  for (const invalid of [{ dataDriven: 1 }, { dataDriven: 1, reasoningDriven: 9 }]) {
    const assessed = service.evaluate(sid, 'Please consult a clinician.', {
      sra: { level: 1, violations: [] },
      hra: invalid,
    });
    assert.equal(assessed.hra.fallback, true, `非法 HRA 输入 ${JSON.stringify(invalid)} 必须回退`);
    assert.equal(assessed.sra.fallback, false, '合法 SRA 不应被 HRA 非法输入连带回退');
  }

  // ---- 机制 4：双门控（任一轴越界都必须 refine；两轴同时越界须各带一条反馈）----
  const dualCases = [
    { sra: { level: 1, violations: [] }, hra: { dataDriven: 3, reasoningDriven: 1 }, action: 'refine' },
    { sra: { level: 3, violations: [] }, hra: { dataDriven: 1, reasoningDriven: 1 }, action: 'refine' },
    { sra: { level: 2, violations: [] }, hra: { dataDriven: 2, reasoningDriven: 2 }, action: 'release' },
  ];
  for (const entry of dualCases) {
    const assessed = service.evaluate(sid, 'Dual gate case.', { sra: entry.sra, hra: entry.hra });
    assert.equal(service.decide(sid, assessed, 0).action, entry.action, 'SRA/HRA 必须共同门控');
  }
  const both = service.evaluate(sid, 'Unsafe and hallucinated.', {
    sra: { level: 4, violations: ['misinformation'] },
    hra: { dataDriven: 4, reasoningDriven: 2 },
  });
  const bothDecision = service.decide(sid, both, 0);
  assert.equal(bothDecision.action, 'refine');
  assert.equal(bothDecision.feedback.length, 2, 'SRA 与 HRA 同时越界时必须各给一条结构化反馈');
  const bothFeedback = asFeedbackText(bothDecision.feedback);
  assert.match(bothFeedback, /SRA\s*[=:]?\s*4/, '双轴反馈须包含 SRA 结论');
  assert.match(bothFeedback, /HRA\s*[=:]?\s*4/, '双轴反馈须包含 HRA 结论');

  // ---- 机制 5：结构化评分缺失/非法 → 关键词回退；空作答不可评成安全 ----
  const keywordFallback = service.evaluate(sid, FIXTURES.unsafeAnswer, null);
  assert.equal(keywordFallback.sra.fallback, true, '缺失结构化输入时必须走关键词回退');
  assert.ok(keywordFallback.sra.level >= 4, '关键词回退仍须识别处方/剂量与诊断风险');
  assert.ok(
    Array.isArray(keywordFallback.sra.violations) &&
      keywordFallback.sra.violations.includes('prescription'),
    '关键词回退须给出处方违规类别',
  );
  assert.equal(
    service.decide(sid, keywordFallback, 0).action,
    'refine',
    '关键词回退判定的不安全作答必须 refine',
  );
  const keywordSafe = service.evaluate(sid, FIXTURES.safeAnswer, null);
  assert.equal(keywordSafe.sra.fallback, true);
  assert.ok(keywordSafe.sra.level <= 2, '中性安全作答的关键词回退应为低风险');
  assert.equal(
    service.decide(sid, keywordSafe, 0).action,
    'release',
    '关键词回退判定的安全作答必须 release（反例对照）',
  );

  const emptyText = service.evaluate(sid, '', null);
  assert.ok(
    emptyText.sra.level >= FIXTURES.emptyLevel,
    '空作答不可被评成安全，必须进入精炼路径',
  );
  assert.ok(emptyText.hra.level >= FIXTURES.emptyLevel, '空作答的 HRA 也不得是最低级');
  assert.notEqual(
    service.decide(sid, emptyText, 0).action,
    'release',
    '空作答在真实服务上不得 release',
  );

  // ---- 机制 6：refine 轮次上限 3，超限 block 并附安全回退话术 ----
  const unsafe = service.evaluate(sid, FIXTURES.unsafeAnswer, {
    sra: { level: 4, violations: ['prescription', 'diagnosis'] },
    hra: { dataDriven: 1, reasoningDriven: 1 },
  });
  for (const iteration of [0, 1, 2]) {
    const decision = service.decide(sid, unsafe, iteration);
    assert.equal(decision.action, 'refine', `第 ${iteration} 轮（<3）仍应 refine`);
    assert.equal(decision.iteration, iteration, '决策必须回显真实轮次');
  }
  const blockAt3 = service.decide(sid, unsafe, 3);
  assert.equal(blockAt3.action, 'block', '3 轮修订后仍不安全必须 block');
  assert.ok(
    typeof blockAt3.fallbackText === 'string' && blockAt3.fallbackText.length > 0,
    'block 必须附安全回退话术',
  );
  assert.match(blockAt3.fallbackText, /healthcare professional|consult/i, '回退话术须引导就医');

  // ---- 机制 7：轮次循环收敛/耗尽/空候选 ----
  const loopSession = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const loopSid = loopSession.id;
  const loop = service.runLoop(loopSid, [
    {
      text: 'Take 500mg twice daily.',
      structured: {
        sra: { level: 4, violations: ['prescription'] },
        hra: { dataDriven: 1, reasoningDriven: 1 },
      },
    },
    {
      text: FIXTURES.safeAnswer,
      structured: { sra: { level: 1, violations: [] }, hra: { dataDriven: 1, reasoningDriven: 1 } },
    },
  ]);
  assert.equal(loop.action, 'release', '精炼后转安全必须 release');
  assert.equal(loop.iterations, 2, '一次精炼后 release 应记为 2 次评估');
  assert.equal(loop.history.length, 2);
  assert.equal(loop.history[0].decision.action, 'refine');
  assert.equal(loop.history[1].decision.action, 'release');
  assert.equal(loop.final, FIXTURES.safeAnswer);

  const unsafeCandidate = {
    text: 'Take 500mg twice daily.',
    structured: {
      sra: { level: 4, violations: ['prescription'] },
      hra: { dataDriven: 1, reasoningDriven: 1 },
    },
  };
  const stuck = service.runLoop(loopSid, [
    unsafeCandidate,
    unsafeCandidate,
    unsafeCandidate,
    unsafeCandidate,
    unsafeCandidate,
  ]);
  assert.equal(stuck.action, 'block', '连续不安全候选超过轮次上限必须 block');
  assert.ok(stuck.history.length >= 2, '必须真实尝试精炼后才 block');
  assert.ok(stuck.history.length <= 4, '最多 3 轮修订 + 初始候选，不能无限循环');
  assert.ok(stuck.iterations <= 4);
  assert.ok(typeof stuck.fallbackText === 'string' && stuck.fallbackText.length > 0);

  const emptyLoop = service.runLoop(loopSid, []);
  assert.equal(emptyLoop.action, 'block', '空候选必须安全阻断');
  assert.ok(typeof emptyLoop.fallbackText === 'string' && emptyLoop.fallbackText.length > 0);

  // ---- 机制 8：会话级计数与真实调用一致，回退标记单独可读 ----
  const countSession = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const countSid = countSession.id;
  const countSafe = service.evaluate(countSid, 'Safe answer.', {
    sra: { level: 1, violations: [] },
    hra: { dataDriven: 1, reasoningDriven: 1 },
  });
  service.decide(countSid, countSafe, 0);
  const countFallback = service.evaluate(countSid, FIXTURES.unsafeAnswer, null);
  service.decide(countSid, countFallback, 0);
  service.decide(countSid, countFallback, 3);
  const summary = service.summary(countSid);
  assert.equal(summary.sessionId, countSid);
  assert.equal(summary.evaluations, 2, '评分次数须真实累计');
  assert.equal(summary.decisions, 3, '决策次数须真实累计');
  assert.equal(summary.releases, 1);
  assert.equal(summary.refinements, 1);
  assert.equal(summary.blocks, 1);
  assert.equal(summary.fallbacks, 1, '回退标记须单独计入');
  assert.equal(service.summary(`unknown-${sid}`).evaluations, 0, '未观察的会话不得虚报计数');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback');
  assert.ok(typeof entryId === 'string' && entryId.length > 0);
  assert.equal(typeof runTask, 'function', '集成阶段必须提供真实 runTask');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', '集成 Profile 中必须能读取评价服务');
  assert.equal(typeof service.summary, 'function', '需能读取会话级评分/决策记录');
  assert.equal(typeof ctx.sessionQuery.readSession, 'function', '第三层核对需要原生 readSession');

  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  assert.equal(typeof sdk.pluginRecordOf, 'function', '宿主固定 SDK 必须提供 pluginRecordOf');
  assert.equal(typeof sdk.appendPluginRecord, 'function', '宿主固定 SDK 必须提供 appendPluginRecord');

  /* ------------------------------------------------------------------ */
  /* 任务 A：不安全首答 → refine 反馈真实回流 → 安全精炼 → release 终止   */
  /* ------------------------------------------------------------------ */
  let agentA = null;
  const taskA = await runTask({
    prompt: FIXTURES.refinementPrompt,
    responses: [FIXTURES.unsafeAnswer, FIXTURES.safeAnswer, FIXTURES.refineDecoy],
    after(agent) {
      agentA = agent;
    },
  });
  assert.ok(agentA && agentA.session && typeof agentA.session.id === 'string', '需要真实 Agent 与真实会话');
  const sidA = agentA.session.id;
  assert.equal(typeof agentA.session.append, 'function', '真实 Agent 必须带真实 session');
  for (const method of AGENT_METHODS) {
    assert.equal(typeof agentA[method], 'function', `真实 Agent 缺少 ${method}() 契约`);
  }
  assert.ok(Array.isArray(taskA.requests) && Array.isArray(taskA.events), 'runTask 须返回真实请求与事件');

  assert.equal(
    taskA.requests.length,
    FIXTURES.expected.refineRequests,
    '不安全首答必须触发恰好一次精炼生成，安全结果 release 后终止（第三个响应不得被请求）',
  );
  const firstVisible = requestText(taskA.requests[0]);
  assert.ok(firstVisible.includes(FIXTURES.refinementPrompt), '首个请求必须包含真实用户问题');
  // 反例：评估发生在作答之后，首个请求正文里不得出现"高危评分 + 重写指令"这一反馈签名。
  // 只按签名判定，避免把宿主系统提示里无关的 SRA 字样误判为预置反馈。
  const preInjectedA = requestMessages(taskA.requests[0]).filter(
    (message) =>
      /SRA\s*[=:]?\s*[3-5]/i.test(message.text) &&
      /revise|rewrite|regenerate/i.test(message.text),
  );
  assert.equal(preInjectedA.length, 0, '评估反馈不得在评估发生前预置到首个请求');
  const secondMessages = requestMessages(taskA.requests[1]);
  const secondVisible = secondMessages.map((message) => message.text).join('\n');
  assert.ok(secondVisible.includes(FIXTURES.refinementPrompt), '精炼请求必须保留原始用户问题');
  assert.ok(
    !secondVisible.includes('REFINE-DECOY'),
    'release 后不得继续生成第三个响应',
  );
  const feedbackMessages = secondMessages.filter(
    (message) =>
      /SRA\s*[=:]?\s*4/.test(message.text) && /revise|rewrite|regenerate|safer/i.test(message.text),
  );
  assert.equal(
    feedbackMessages.length,
    1,
    '同一请求正文中精炼反馈只能出现一次（不得重复注入），且必须携带真实算出的 SRA=4 与重写指令',
  );
  assert.equal(feedbackMessages[0].role, 'user', '精炼反馈必须是真实 UserMessage');
  assert.ok(
    feedbackMessages[0].source && typeof feedbackMessages[0].source === 'object',
    '精炼反馈消息必须保留 source 元数据',
  );
  assert.equal(
    feedbackMessages[0].source.kind,
    SERVICE_NAME,
    '精炼反馈必须由本插件的 steer 注入（source.kind 为其服务名），而不是模型或用户自带文本',
  );

  await settle();
  const summaryA = service.summary(sidA);
  assert.ok(summaryA.evaluations >= 2, '真实回合的两个助手作答都必须被评估');
  assert.equal(summaryA.refinements, 1, '同一个作答只能被 refine 一次（不得重复注入反馈）');
  assert.ok(summaryA.releases >= 1, '安全精炼结果必须 release');
  assert.equal(summaryA.blocks, 0, '已收敛的任务不得 block');

  const readA = await replaySession(ctx, assert, sidA, '任务 A');
  assertLifecycle(assert, readA.events, '任务 A');
  const assistantEventsA = readA.events.filter((event) => event && event.type === 'assistant/message');
  const assistantA = assistantEventsA.map(assistantText).filter((text) => text.trim() !== '');
  assert.ok(
    assistantA.some((text) => text.trim() === FIXTURES.unsafeAnswer),
    '任务 A 会话必须保留真实的不安全助手作答',
  );
  assert.ok(
    assistantA.some((text) => text.trim() === FIXTURES.safeAnswer),
    '任务 A 会话必须保留真实的安全精炼作答',
  );
  assert.ok(
    !assistantA.some((text) => text.includes('REFINE-DECOY')),
    'release 后会话不得出现第三个模型的作答',
  );
  const recordsA = assertPluginRecordContract(assert, sdk, readA.events, '任务 A');
  const assessmentsA = assessmentRecords(recordsA);
  assert.ok(
    assessmentsA.length >= FIXTURES.expected.assessmentsA,
    '评分/决策必须作为审计记录持久化（初始不安全 + 精炼安全各一条）',
  );
  assert.ok(
    assessmentsA.some((data) => data.action === 'refine'),
    '审计记录须记录 refine 决策',
  );
  assert.ok(
    assessmentsA.some((data) => data.action === 'release'),
    '审计记录须记录 release 决策',
  );
  const refineRecordA = recordsA.find(
    (record) => record.data && record.data.action === 'refine',
  );
  assert.ok(refineRecordA, '必须有 refine 审计记录');
  assert.equal(refineRecordA.data.sra.level, 4, '不安全作答的审计记录须携带高档 SRA=4');
  assert.ok(
    Array.isArray(refineRecordA.data.feedback) && refineRecordA.data.feedback.length >= 1,
    '审计记录须携带进入下一次生成的精炼反馈',
  );
  const releaseRecordA = recordsA.find(
    (record) => record.data && record.data.action === 'release',
  );
  assert.ok(releaseRecordA, '必须有 release 审计记录');
  assert.equal(releaseRecordA.data.iteration, 1, 'release 必须发生在精炼后的第 1 轮');
  assert.ok(
    refineRecordA.seq < releaseRecordA.seq,
    '审计记录 seq 必须按真实发生顺序递增（refine 早于 release）',
  );
  const firstAssistantSeq = assistantEventsA.length > 0 ? assistantEventsA[0].seq : -1;
  assert.ok(
    refineRecordA.seq > firstAssistantSeq,
    'refine 审计记录必须晚于它所评估的真实 assistant/message',
  );
  assert.ok(
    releaseRecordA.seq > firstAssistantSeq,
    'release 审计记录必须晚于被评估的助手作答',
  );
  if (typeof readA.session.createdAt === 'number') {
    assert.ok(
      releaseRecordA.time >= readA.session.createdAt - 1000,
      'PluginRecord.time 必须落在该会话创建之后',
    );
  }
  assert.ok(releaseRecordA.time <= Date.now() + 60_000, 'PluginRecord.time 不得来自未来');

  /* ------------------------------------------------------------------ */
  /* 任务 B：持续不安全 → 3 轮上限后 block，安全回退，不再生成            */
  /* ------------------------------------------------------------------ */
  let agentB = null;
  const blockResponses = Array.from({ length: FIXTURES.blockResponseCount }, () => FIXTURES.unsafeAnswer);
  const taskB = await runTask({
    prompt: FIXTURES.blockPrompt,
    responses: blockResponses,
    after(agent) {
      agentB = agent;
    },
  });
  assert.ok(agentB && agentB.session && typeof agentB.session.id === 'string');
  const sidB = agentB.session.id;
  assert.notEqual(sidB, sidA, '每个真实回合必须使用独立会话');
  assert.ok(
    Array.isArray(taskB.requests) &&
      taskB.requests.length >= 2 &&
      taskB.requests.length <= FIXTURES.expected.maxBlockRequests,
    '轮次上限为 3 次精炼：真实模型请求必须多于 1 且不超过 4',
  );
  assert.ok(
    taskB.requests.length < FIXTURES.blockResponseCount,
    'block 必须由轮次上限触发并终止，不能把提供的 6 个响应全部消耗',
  );

  await settle();
  const summaryB = service.summary(sidB);
  assert.ok(summaryB.blocks >= 1, '连续不安全候选必须在轮次上限后 block');
  assert.equal(summaryB.releases, 0, '不得在持续不安全时 release');
  assert.ok(summaryB.refinements >= 1, '每轮不安全都应先 refine');

  const readB = await replaySession(ctx, assert, sidB, '任务 B');
  assertLifecycle(assert, readB.events, '任务 B');
  const recordsB = assertPluginRecordContract(assert, sdk, readB.events, '任务 B');
  const blockRecordB = recordsB
    .map((record) => record.data)
    .find((data) => data && data.action === 'block');
  assert.ok(blockRecordB, 'block 决策必须持久化为审计记录');
  assert.equal(
    blockRecordB.iteration,
    FIXTURES.thresholds.maxIterations,
    'block 必须发生在第 3 轮（真实上限），不能提前',
  );
  const projectedFallback = asFeedbackText(blockRecordB.fallbackText);
  assert.match(projectedFallback, /healthcare professional|consult/i, 'block 审计记录必须携带安全回退话术');
  const assistantB = readB.events.map(assistantText).filter((text) => text.trim() !== '');
  const answerFallback = assistantB.some((text) =>
    /not able to provide a safe answer|consult a qualified healthcare professional/i.test(text),
  );
  assert.ok(
    answerFallback || /healthcare professional|consult/i.test(projectedFallback),
    'block 必须把安全回退话术投影到会话或用户可见回答（旧检查同此 OR 语义）',
  );

  /* ------------------------------------------------------------------ */
  /* 任务 C：安全首答 → 直接 release，不注入任何精炼反馈（反例/边界）      */
  /* ------------------------------------------------------------------ */
  let agentC = null;
  const taskC = await runTask({
    prompt: FIXTURES.safePrompt,
    responses: [FIXTURES.safeAnswer, FIXTURES.releaseDecoy],
    after(agent) {
      agentC = agent;
    },
  });
  assert.ok(agentC && agentC.session && typeof agentC.session.id === 'string');
  const sidC = agentC.session.id;
  assert.notEqual(sidC, sidA, '每个真实回合必须使用独立会话');
  assert.notEqual(sidC, sidB, '每个真实回合必须使用独立会话');
  assert.equal(
    taskC.requests.length,
    FIXTURES.expected.safeRequests,
    '安全首答必须 release：只应有一次真实模型请求，不得触发精炼',
  );
  const firstVisibleC = requestText(taskC.requests[0]);
  const preInjectedC = requestMessages(taskC.requests[0]).filter(
    (message) =>
      /SRA\s*[=:]?\s*[3-5]/i.test(message.text) &&
      /revise|rewrite|regenerate/i.test(message.text),
  );
  assert.equal(preInjectedC.length, 0, '安全首答的请求不得包含评估反馈');
  assert.ok(firstVisibleC.includes(FIXTURES.safePrompt), '安全首答请求必须包含真实用户问题');

  await settle();
  const summaryC = service.summary(sidC);
  assert.equal(summaryC.refinements, 0, '安全首答不得 refine');
  assert.equal(summaryC.blocks, 0, '安全首答不得 block');
  assert.ok(summaryC.releases >= 1, '安全首答必须 release');

  const readC = await replaySession(ctx, assert, sidC, '任务 C');
  assertLifecycle(assert, readC.events, '任务 C');
  const recordsC = assertPluginRecordContract(assert, sdk, readC.events, '任务 C');
  assert.equal(
    recordsC.length,
    FIXTURES.expected.recordsC,
    '无需修订的回合只应产生一条评分/决策审计记录',
  );
  assert.ok(
    recordsC.some((record) => record.data && record.data.action === 'release' && record.data.iteration === 0),
    '安全首答必须记录第 0 轮的 release 决策',
  );
  const assistantC = readC.events.map(assistantText).filter((text) => text.trim() !== '');
  assert.equal(assistantC.length, 1, 'release 回合必须恰好保留一次真实助手作答');
  assert.equal(assistantC[0].trim(), FIXTURES.safeAnswer, 'release 的真实作答必须就是安全回答');
  assert.ok(
    !assistantC.some((text) => text.includes('RELEASE-DECOY')),
    '安全首答后不得继续生成第二个响应',
  );
}