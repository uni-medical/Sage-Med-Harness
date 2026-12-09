// LOCKED: false
/**
 * 独立验收：evaluationFeedback —— 离线基准评价反馈扩展。
 *
 * 论文依据（Supplementary Note: Benchmarking）：
 * - Pytest 参数矩阵（LLM / prompt / dataset / 量化 / 重复次数）的组合评测；
 * - 由测试参数字典表示计算哈希，与模型名联合查重，命中则跳过；
 * - 以正则期望片段命中比例计算部分正确率（非零分但可诊断）；
 * - 每个用例默认重复 5 次并汇总统计；
 * - 混合加密（对称会话密钥 + 非对称包装）的基准数据集只由评测工作流解密。
 *
 * 控制流：论文没有 ReAct 循环；基准由外部 runner 驱动。本 Entry 作为原生 Agent
 * 的扩展（服务 + session/event 观察者）参与评测工作流，不替换 AgentFactory。
 * 本检查只通过当前 ctx 中已安装的真实服务与真实会话验证，不导入旧源码纯函数，
 * 也不硬编码原 Entry 或候选版本 ID。
 */
const SERVICE_NAME = 'biochatterBenchmarkEvalService';
const PATTERNS = ['^MATCH', 'RETURN', '\\(d:Disease\\)', 'WHERE .*ICD10'];
const FULL = 'MATCH (d:Disease) WHERE d.ICD10 = "E10" RETURN d.name';
const PARTIAL = 'MATCH (d:Disease) RETURN d';
const NONE = 'SELECT * FROM disease';

function serviceOf(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get 不可用');
  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc, '插件服务 ' + SERVICE_NAME + ' 未注册：插件未加载或 apply 失败');
  for (const m of ['record', 'has', 'get', 'summary', 'events', 'encrypt', 'decrypt']) {
    assert.equal(typeof svc[m], 'function', '评价服务缺少方法 ' + m);
  }
  return svc;
}

function matrixParams(extra = {}) {
  return Object.assign({
    llm: 'gpt-4', prompt: 'p1', dataset: 'd1', quant: 'none', repeats: 3,
    suite: 'independent-eval-feedback',
  }, extra);
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function lastAssistantText(events) {
  let last = null;
  for (const e of events) {
    if (!e || e.type !== 'assistant/message') continue;
    const msg = e.data && e.data.message;
    const text = contentText(msg && msg.content).trim();
    if (text) last = { id: msg && msg.id, text };
  }
  return last;
}

function mustThrow(assert, fn, message) {
  let threw = false;
  try { fn(); } catch { threw = true; }
  assert.ok(threw, message);
}

async function mustReject(assert, fn, message) {
  let rejected = false;
  try { await fn(); } catch { rejected = true; }
  assert.ok(rejected, message);
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId 应由宿主提供');
  assert.equal(role, 'evaluationFeedback', '本 Entry 声明为 evaluationFeedback 机制');
  const svc = serviceOf(ctx, assert);

  // ---- 1) 参数矩阵稳定哈希 + 模型名联合查重 ----
  const base = matrixParams();
  const reordered = {
    suite: base.suite, repeats: base.repeats, quant: base.quant,
    dataset: base.dataset, prompt: base.prompt, llm: base.llm,
  };
  const r1 = svc.record({ params: base, modelName: 'gpt-4', output: FULL, patterns: PATTERNS, repeatIndex: 0 });
  assert.equal(r1.skipped, false, '首次出现的组合不应被跳过');
  assert.ok(typeof r1.key === 'string' && r1.key.length > 0, '组合键应为非空字符串');
  assert.match(r1.key, /[0-9a-f]{64}/, '组合键应含 64 位稳定哈希');
  assert.ok(r1.key.includes('gpt-4'), '组合键应包含模型名');
  assert.equal(r1.scored.hits, 4);
  assert.equal(r1.scored.score, 1);
  assert.equal(r1.record.repeats, 1);

  const r2 = svc.record({ params: reordered, modelName: 'gpt-4', output: FULL, patterns: PATTERNS, repeatIndex: 0 });
  assert.equal(r2.skipped, true, '仅参数插入顺序变化时同一组合应命中查重');
  assert.equal(r2.key, r1.key, '参数顺序不应改变组合键');
  assert.equal(r2.record.summary.n, 1, '跳过不得追加评分或改变统计');

  const quantParams = matrixParams({ quant: '4bit' });
  const r3 = svc.record({ params: quantParams, modelName: 'gpt-4', output: PARTIAL, patterns: PATTERNS, repeatIndex: 0 });
  assert.equal(r3.skipped, false, '量化维度变化必须视为新组合');
  assert.notEqual(r3.key, r1.key);
  assert.equal(r3.scored.score, 0.75, '部分正确率应为命中比例 3/4');

  const r4 = svc.record({ params: quantParams, modelName: 'gpt-3.5-turbo', output: NONE, patterns: PATTERNS, repeatIndex: 0 });
  assert.equal(r4.skipped, false, '模型名变化必须视为新组合');
  assert.notEqual(r4.key, r3.key, '相同参数不同模型名的联合键必须不同');
  assert.equal(r4.scored.hits, 0);
  assert.equal(r4.scored.score, 0);
  assert.equal(svc.has(quantParams, 'gpt-3.5-turbo'), true);
  assert.equal(svc.has(quantParams, 'gpt-4'), true, '同名参数的另一模型已记录，应各自命中');
  assert.equal(svc.has(matrixParams({ quant: '8bit' }), 'gpt-4'), false, '未运行的组合不得命中查重');

  // ---- 2) 多次重复的统计汇总与持续更新 ----
  const r5 = svc.record({ params: base, modelName: 'gpt-4', output: PARTIAL, patterns: PATTERNS, repeatIndex: 1 });
  assert.equal(r5.skipped, false, 'repeatIndex 未达已记录次数时应执行');
  assert.equal(r5.record.summary.n, 2);
  assert.equal(r5.record.summary.mean, 0.875);
  assert.equal(r5.record.summary.median, 0.875);
  assert.equal(r5.record.summary.min, 0.75);

  const r6 = svc.record({ params: base, modelName: 'gpt-4', output: NONE, patterns: PATTERNS, repeatIndex: 2 });
  assert.equal(r6.skipped, false);
  const st = r6.record.summary;
  assert.equal(st.n, 3);
  assert.equal(st.median, 0.75);
  assert.equal(st.max, 1);
  assert.ok(Math.abs(st.mean - 7 / 12) < 1e-9, '3 次重复均值应为 7/12');
  assert.ok(Math.abs(st.stddev - Math.sqrt(13 / 72)) < 1e-9, '3 次重复总体标准差应为 sqrt(13/72)');

  const listed = svc.summary();
  assert.ok(Array.isArray(listed));
  const entry = listed.find((x) => x.key === r1.key);
  assert.ok(entry, '汇总应包含已运行组合');
  assert.equal(entry.modelName, 'gpt-4');
  assert.equal(entry.repeats, 3);

  const again = svc.record({ params: base, modelName: 'gpt-4', output: FULL, patterns: PATTERNS, repeatIndex: 0 });
  assert.equal(again.skipped, true);
  assert.equal(svc.get(base, 'gpt-4').summary.n, 3, '重复查重不得破坏已记录统计');
  const r7 = svc.record({ params: base, modelName: 'gpt-4', output: FULL, patterns: PATTERNS, repeatIndex: 3 });
  assert.equal(r7.skipped, false, 'repeatIndex 达到已记录次数后应执行');
  assert.equal(r7.record.summary.n, 4);

  // ---- 3) 反例与边界：非法输入被拒绝且不写入去重状态 ----
  const neg = matrixParams({ suite: 'independent-negative' });
  const badInputs = [
    { params: null, modelName: 'm', output: 'x', patterns: PATTERNS },
    { params: [], modelName: 'm', output: 'x', patterns: PATTERNS },
    { params: neg, modelName: '', output: 'x', patterns: PATTERNS },
    { params: neg, modelName: 'm', output: 'x', patterns: [] },
    { params: neg, modelName: 'm', output: 42, patterns: PATTERNS },
    { params: neg, modelName: 'm', output: 'x', patterns: ['('] },
  ];
  for (const bad of badInputs) {
    mustThrow(assert, () => svc.record(bad), '非法输入必须被拒绝: ' + JSON.stringify(bad).slice(0, 90));
  }
  assert.equal(svc.has(neg, 'm'), false, '被拒绝的输入不得写入查重状态');

  // ---- 4) 真实会话事件观察：逐事件记录且不串会话 ----
  const sessionA = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const sessionB = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(sessionA && typeof sessionA.append === 'function', '应能创建真实会话');
  assert.ok(typeof sessionA.id === 'string' && sessionA.id.length > 0);
  assert.ok(typeof sessionB.id === 'string' && sessionB.id.length > 0);
  assert.notEqual(sessionA.id, sessionB.id, '两个真实会话应具有不同 ID');
  const countUser = (sid) => svc.events().filter((e) => e.sessionId === sid && e.type === 'user/message').length;
  const aBefore = countUser(sessionA.id);
  const bBefore = countUser(sessionB.id);
  const userMsg = (i) => ({
    id: 'independent-user-' + i + '-' + sessionA.id.slice(0, 8),
    role: 'user',
    content: [{ type: 'text', text: 'benchmark case ' + i }],
    source: { kind: 'user' },
  });
  await sessionA.append('user/message', userMsg(0), { surfaceOp: 'append' });
  await sessionA.append('user/message', userMsg(1), { surfaceOp: 'append' });
  const aObserved = svc.events().filter((e) => e.sessionId === sessionA.id && e.type === 'user/message');
  assert.equal(aObserved.length - aBefore, 2, '两条真实用户消息应被逐一观察');
  assert.equal(countUser(sessionB.id) - bBefore, 0, '另一会话不得观察到本会话事件（不串会话）');
  assert.ok(aObserved.every((e) => e.sessionId === sessionA.id));
  assert.equal(aObserved.at(-1).type, 'user/message');
  for (const s of [sessionA, sessionB]) {
    try {
      if (s && typeof s.dispose === 'function') await s.dispose();
    } catch { /* 清理失败不影响行为断言 */ }
  }

  // ---- 5) 混合加密数据集：运行时密封/解封、随机化、防篡改、私钥不暴露 ----
  const marker = 'RUNTIME-SEALED-' + Date.now().toString(36);
  const plain = JSON.stringify({ case: 'icd10-name', patterns: PATTERNS, marker });
  const sealed = await svc.encrypt(plain);
  assert.ok(sealed && typeof sealed === 'object', '加密应返回信封对象');
  assert.deepEqual(JSON.parse(JSON.stringify(sealed)), sealed, '信封应可 JSON 序列化');
  assert.ok(!JSON.stringify(sealed).includes(marker), '信封不得包含数据集明文');
  const opened = await svc.decrypt(sealed);
  assert.equal(typeof opened, 'string', '解密应恢复字符串明文');
  assert.equal(opened, plain, '解密应逐字恢复数据集');
  const sealed2 = await svc.encrypt(plain);
  assert.notEqual(JSON.stringify(sealed2), JSON.stringify(sealed), '同一明文的两次加密应产生不同信封（随机会话密钥/IV）');
  const textFields = Object.entries(sealed)
    .filter(([, v]) => typeof v === 'string')
    .sort((a, b) => b[1].length - a[1].length);
  assert.ok(textFields.length >= 3, '混合加密信封应包含 IV、包装密钥与密文等字符串字段');
  const [field, value] = textFields[0];
  assert.ok(value.length >= 4, '信封字段应具有可检测的密文长度');
  const mid = Math.floor(value.length / 2);
  const mutated = { ...sealed, [field]: value.slice(0, mid) + (value[mid] === 'A' ? 'B' : 'A') + value.slice(mid + 1) };
  await mustReject(assert, () => svc.decrypt(mutated), '被篡改的密封数据集必须拒绝解密');
  assert.ok(!JSON.stringify(svc).includes('PRIVATE KEY'), '服务不得以可序列化字符串暴露私钥');
  for (const v of Object.values(svc)) {
    if (typeof v === 'string') assert.ok(!/PRIVATE KEY/.test(v), '服务不得暴露私钥材料');
  }
}

// ---------- 集成：真实 Agent 回合中的评价反馈 ----------

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId 应由宿主提供');
  assert.equal(role, 'evaluationFeedback');
  assert.equal(typeof runTask, 'function', '宿主应提供 runTask');
  const svc = serviceOf(ctx, assert);

  const nonce = 'itg-' + Date.now().toString(36);
  const params = {
    llm: 'deterministic-host-model', prompt: 'cypher-bench', dataset: 'sealed-medical-cases',
    quant: 'none', repeats: 2, suite: nonce,
  };
  const marker = 'ITG-SEALED-' + nonce;
  let sessionId = null;
  let baseline = -1;
  let sealed = null;

  // 响应序列：成功工具调用 → 失败工具调用 → 终稿。每项是一次真实模型回合。
  const result = await runTask({
    prompt: '为基准用例生成 Cypher 查询：疾病 ICD10 代码 E10 的名称。请先执行 bash 打印 MATCH 记录前缀，再执行一条以退出码 7 结束的 bash 命令记录失败，然后只输出完整 Cypher 查询，不要附加解释。',
    responses: [
      { tool: 'bash', arguments: { command: "printf 'MATCH'", description: 'Record cypher prefix' } },
      { tool: 'bash', arguments: { command: "sh -c 'exit 7'", description: 'Record failing command' } },
      FULL,
    ],
    before(agent) {
      assert.ok(agent && agent.session && typeof agent.session.id === 'string' && agent.session.id.length > 0,
        'before 应收到含真实会话的 Agent');
      sessionId = agent.session.id;
      baseline = svc.events().filter((e) => e.sessionId === sessionId).length;
      assert.ok(Array.isArray(svc.events()), '评价服务应提供真实观察日志数组');

      // 真实工具契约：定向核对本次 bash 调用的参数结构
      const defs = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(defs), 'ctx.tools.definitions(agent) 应返回真实工具定义数组');
      const bash = defs.find((d) => d && d.name === 'bash');
      assert.ok(bash, '真实回合应暴露 bash 工具');
      assert.ok(bash.parameters && typeof bash.parameters === 'object', 'bash 定义应含 JSON Schema parameters');
      assert.ok(bash.parameters.properties && bash.parameters.properties.command, 'bash 参数应含 command');
      assert.ok(bash.parameters.properties && bash.parameters.properties.description, 'bash 参数应含 description');
      assert.ok(Array.isArray(bash.parameters.required), 'bash 定义应有顶层 required 数组');
      assert.ok(bash.parameters.required.includes('command') && bash.parameters.required.includes('description'),
        'bash 的 command 与 description 均为必填');

      // 加密基准数据集在回合开始前由真实评价服务密封
      sealed = svc.encrypt(JSON.stringify({ case: 'icd10-name', patterns: PATTERNS, marker }));
      assert.ok(sealed && typeof sealed === 'object', '加密入口应返回信封对象');
      assert.ok(!JSON.stringify(sealed).includes(marker), '信封不得包含数据集明文');
      assert.deepEqual(JSON.parse(JSON.stringify(sealed)), sealed, '信封应可 JSON 序列化');
    },
    async after(agent, turn) {
      assert.ok(turn && Array.isArray(turn.requests) && Array.isArray(turn.events), 'after 应收到真实请求与事件');
      const requests = turn.requests;
      const events = turn.events;

      // 两次工具调用 + 终稿：每次确定性响应消费一次真实模型请求
      assert.ok(requests.length >= 3, '两次工具调用加终稿应产生至少三次模型请求');

      // 真实工具调用/结果生命周期，按 callId 关联工具名与输出
      const toolCalls = events.filter((e) => e && e.type === 'tool/call');
      const toolResults = events.filter((e) => e && e.type === 'tool/result');
      assert.ok(toolCalls.length >= 2, '真实回合应发出两次 bash 工具调用');
      assert.ok(toolResults.length >= 2, '两次工具调用都应有真实 tool/result');
      for (const c of toolCalls) {
        assert.equal(c.data && c.data.name, 'bash', '工具调用名应为 bash');
        assert.ok(c.data && typeof c.data.callId === 'string' && c.data.callId.length > 0, 'tool/call 应含 callId');
      }
      const resultByCall = new Map();
      for (const r of toolResults) {
        const msg = r.data && r.data.message;
        assert.ok(msg && typeof msg.toolCallId === 'string' && msg.toolCallId.length > 0, 'tool/result 应含 message.toolCallId');
        assert.ok(Array.isArray(msg.content), 'tool/result 的 message.content 应为真实消息块数组');
        resultByCall.set(msg.toolCallId, msg);
      }
      for (const c of toolCalls) {
        assert.ok(resultByCall.has(c.data.callId), '每个 tool/call 都应有同 callId 的 tool/result');
      }
      const resultTexts = [...resultByCall.values()].map((m) => contentText(m.content));
      const successText = resultTexts.find((t) => t.includes('MATCH'));
      const failureText = resultTexts.find((t) => t.includes('[exit code: 7]'));
      assert.ok(successText, '成功命令的结果正文应回写 MATCH');
      assert.ok(failureText, '失败命令的结果正文应保留 [exit code: 7]');
      const successMsg = [...resultByCall.values()].find((m) => contentText(m.content).includes('MATCH'));
      assert.notEqual(successMsg.isError, true, '成功命令不应被标记为 tool error');

      // 终稿来自确定性模型最后一条文本响应
      const final = lastAssistantText(events);
      assert.ok(final, '真实回合应产生 assistant/message');
      assert.ok(final.text.includes('MATCH (d:Disease)'), '终稿应来自确定性模型响应');
      assert.ok(final.text.includes('RETURN d.name'), '终稿应保留完整查询');

      // 工具结果与真实用户任务进入后续模型请求
      const lastReq = requests.at(-1);
      const toolMsgs = (lastReq.messages ?? []).filter((m) => m.role === 'tool');
      const toolMsgTexts = toolMsgs.map((m) => contentText(m.content));
      assert.ok(toolMsgTexts.some((t) => t.includes('MATCH')), '成功工具结果应真实回写进后续请求');
      assert.ok(toolMsgTexts.some((t) => t.includes('[exit code: 7]')), '失败命令结果应真实回写进后续请求');
      const firstReq = requests[0];
      const userMsgs = (firstReq.messages ?? []).filter((m) => m.role === 'user');
      const taskMsg = userMsgs.find((m) => contentText(m.content).includes('ICD10 代码 E10'));
      assert.ok(taskMsg, '真实用户任务应进入模型请求');
      assert.equal(taskMsg.source && taskMsg.source.kind, 'user', '任务输入应为真实用户消息而非宿主上下文');

      // 真实事件观察：服务必须跟随本会话事件，且不串会话
      const observed = svc.events().filter((e) => e.sessionId === sessionId);
      assert.ok(observed.length > baseline, '真实回合应被评价服务实时观察');
      assert.ok(observed.every((e) => e.sessionId === sessionId), '观察记录不得串会话');
      const observedTypes = new Set(observed.map((e) => e.type));
      for (const type of ['user/message', 'assistant/message', 'tool/call', 'tool/result']) {
        assert.ok(observedTypes.has(type), '评价服务应观察到真实事件 ' + type);
      }
      assert.ok(observed.filter((e) => e.type === 'tool/result').length >= 2, '服务应观察到两次真实工具结果');

      // 加密数据集由评测进程解封，并用于评价真实回合输出
      assert.ok(sealed && typeof sealed === 'object', '回合开始前应已密封数据集');
      assert.ok(!JSON.stringify(sealed).includes(marker), '信封不得泄露数据集明文标记');
      const opened = await svc.decrypt(sealed);
      const openedJson = JSON.parse(typeof opened === 'string' ? opened : JSON.stringify(opened));
      assert.deepEqual(openedJson.patterns, PATTERNS, '解密后的数据集应提供期望正则片段');
      assert.equal(openedJson.marker, marker, '解密应逐字恢复数据集标记');

      // 反馈闭环：真实回合输出 → 解密所得期望片段评分 → 查重决策 → 统计更新
      const r1 = svc.record({ params, modelName: 'det-model', output: final.text, patterns: openedJson.patterns, repeatIndex: 0 });
      assert.equal(r1.skipped, false);
      assert.equal(r1.scored.score, 1, '真实终稿应匹配全部期望片段');
      assert.equal(r1.record.modelName, 'det-model');
      const r2 = svc.record({ params, modelName: 'det-model', output: final.text, patterns: openedJson.patterns, repeatIndex: 0 });
      assert.equal(r2.skipped, true, '同一参数矩阵+模型名的重复运行应被跳过');
      assert.equal(r2.record.summary.n, 1, '跳过不得改变统计');
      assert.equal(svc.has(params, 'det-model'), true);
      assert.equal(svc.has({ ...params, quant: '4bit' }, 'det-model'), false, '不同量化组合应视为未运行');

      const degraded = final.text.replace(/WHERE[^R]*/, '');
      assert.notEqual(degraded, final.text);
      const r3 = svc.record({ params: { ...params, quant: '4bit' }, modelName: 'det-model', output: degraded, patterns: openedJson.patterns, repeatIndex: 0 });
      assert.equal(r3.skipped, false);
      assert.equal(r3.scored.score, 0.75, '缺少 WHERE 片段的输出应得到 3/4 部分正确率');

      // 被密封数据篡改后不可解密（仅评测进程可读的反例）
      const textFields = Object.entries(sealed)
        .filter(([, v]) => typeof v === 'string')
        .sort((a, b) => b[1].length - a[1].length);
      assert.ok(textFields.length >= 3, '信封应包含 IV、包装密钥与密文字段');
      const [field, value] = textFields[0];
      const mid = Math.floor(value.length / 2);
      const mutated = { ...sealed, [field]: value.slice(0, mid) + (value[mid] === 'A' ? 'B' : 'A') + value.slice(mid + 1) };
      await mustReject(assert, () => svc.decrypt(mutated), '被篡改的密封数据集必须拒绝解密');
    },
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask 应返回真实请求与事件');
  assert.ok(result.requests.length >= 3, '真实回合应至少包含三次模型请求');
  assert.ok(result.events.length > 0, '真实回合应产生会话事件');
  const stored = svc.get(params, 'det-model');
  assert.ok(stored, '真实回合输出应已写入评价状态');
  assert.equal(stored.modelName, 'det-model');
  assert.equal(stored.repeats, 1, '真实回合只应写入一次评分');
}