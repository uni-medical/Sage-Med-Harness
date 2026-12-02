// LOCKED: false
/**
 * 独立行为验收：evaluationFeedback（确定性证据核对 + 校验反馈循环，论文 §3.2.3 验证环、§5.2 消融）。
 *
 * 覆盖本 Entry 声明的四项核心机制：
 *   M1 真实服务注册与证据核对（数字/词项是否出现在原文、判定标签是否与证据一致）→ 结构化错误定位 + 修正建议；
 *   M2 由真实会话事件驱动（session/event：user/message 提供原始证据，assistant/message 提供生成器输出，step/end 收束一轮）；
 *   M3 重试预算（默认 3，可配置）与终止：nextAttempt 的边界 + 真实 Agent 回合中实际触发的重试与最终接受；
 *   M4 每轮通过与失败、重试次数、消融统计（启用校验 vs 跳过校验）可被宿主读取。
 *
 * 输入契约（修复实现必须满足，均可确定性验证）：
 *   - assistant 输出正文若是 JSON 对象 {"claims":[{"id","value","label","expectedLabel"}...]}，则视为一轮生成器输出；
 *     非 claims JSON 的正文不属于核对对象（不判失败）。
 *   - 原始证据取自本轮最近一条 user/message 的文本块（event.data.content）。
 *   - 一轮 step 只记录一次校验（不得重复计数）。
 */

const EVIDENCE = '原始轉錄：受試者答 100 減 7 為 93，再減 7 為 84。';
const EVIDENCE_WITH_76 = EVIDENCE + ' 另有 76 這個複述。';

const CLAIMS_OK = [
  { id: 's1', value: '93' },
  { id: 's2', value: '84' },
];

// 76 未出现在 EVIDENCE 中：模拟 Serial 7 任务中模型捏造的答案（论文图 14）。
const CLAIMS_HALLUCINATED = [
  { id: 's1', value: '93' },
  { id: 's2', value: '84' },
  { id: 's3', value: '76' },
];

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function userMessage(id, text) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}

function assistantMessage(id, text) {
  return {
    turn: 0,
    step: 0,
    message: { id, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model' } },
    stream: [],
  };
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function diff(before, after, key) {
  return num(after && after[key]) - num(before && before[key]);
}

function lastVerifyRecord(service) {
  const records = typeof service.getRecords === 'function' ? service.getRecords() : [];
  const verifies = records.filter((r) => r && r.kind === 'verify');
  return verifies.length > 0 ? verifies[verifies.length - 1] : undefined;
}

/** 场景一：真实 Profile 中的真实服务 + 真实会话事件。 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx, 'ctx required');
  assert.equal(role, 'evaluationFeedback');

  const service = ctx.reflect.get('acpVerifierService');
  assert.ok(service, 'Entry 必须在当前 Profile 中注册 acpVerifierService（真实服务，不依赖 ctx.xxx 便捷属性）');
  for (const method of ['verify', 'nextAttempt', 'recordAblation', 'getStats', 'getRecords']) {
    assert.equal(typeof service[method], 'function', `service.${method} 必须是可调用方法`);
  }

  // --- M1 证据核对：同一组 claim，原文变化 → 判定变化（真实服务调用） ---
  const failed = service.verify(CLAIMS_HALLUCINATED, EVIDENCE, { task: 'serial7' });
  assert.equal(failed.ok, false, '原文中不存在的数字必须判失败');
  assert.equal(failed.total, 3, '逐项核对：3 条 claim 全部参与核对');
  assert.equal(failed.passed, 2);
  assert.equal(failed.failed, 1);
  assert.equal(failed.feedback.length, 1, '只有捏造的那一条产生反馈');
  const fb = failed.feedback[0];
  assert.equal(fb.id, 's3', '错误定位必须指向具体 claim');
  assert.ok(Array.isArray(fb.issues) && fb.issues.length >= 1, '反馈必须带结构化 issue 列表');
  const issue = fb.issues[0];
  assert.equal(typeof issue.code, 'string');
  assert.ok(issue.code.trim().length > 0, 'issue.code 必须可读（区分证据缺失/标签不一致）');
  assert.match(textOf(issue.detail), /76/, 'issue.detail 必须包含被质疑的具体值');
  assert.ok(typeof issue.suggestion === 'string' && issue.suggestion.trim().length > 0, '必须给出修正建议');

  // 反例：同一 claim 在确实包含该数字的原文中必须通过（不得恒定失败）。
  const present = service.verify([{ id: 's3', value: '76' }], EVIDENCE_WITH_76);
  assert.equal(present.ok, true, '原文含 76 时同一 claim 必须通过');

  const clean = service.verify(CLAIMS_OK, EVIDENCE);
  assert.equal(clean.ok, true, '全部有据的 claim 必须通过');
  assert.equal(clean.failed, 0);

  // 论文 §3.2.3 的原始转录是粤语口语数字（九十三/八十四），阿拉伯数字作答必须能对齐。
  const spoken = service.verify([{ id: 'q1', value: '93' }, { id: 'q2', value: '84' }], '一百減七仲有九十三，再減七仲有八十四');
  assert.equal(spoken.ok, true, '口语数字转录必须与阿拉伯数字作答对齐（不得因未归一化而误报）');
  const spokenHallucination = service.verify([{ id: 'q1', value: '76' }], '一百減七仲有九十三');
  assert.equal(spokenHallucination.ok, false, '口语转录中不存在的 76 仍必须判失败');
  assert.equal(spokenHallucination.feedback[0].issues[0].code, 'value-not-in-evidence');

  // 判定标签与证据一致性（论文抽象任务：用轆去行 被判 true）。
  const labelMismatch = service.verify(
    [{ id: 'abs-q1', value: '交通工具', label: true, expectedLabel: false }],
    '受試者答：交通工具',
  );
  assert.equal(labelMismatch.ok, false, '标签与证据判定不一致必须失败');
  assert.match(JSON.stringify(labelMismatch.feedback), /label/i, '反馈必须标明标签不一致类别');

  // 边界与非法输入。
  const empty = service.verify([], EVIDENCE);
  assert.equal(empty.ok, true, '空 claim 集不得误报失败');
  assert.equal(empty.total, 0);
  assert.throws(() => service.verify('not-an-array', EVIDENCE), TypeError, 'claim 集必须是数组');
  assert.throws(() => service.verify(CLAIMS_OK, 123), TypeError, '证据必须是字符串');
  assert.throws(() => service.verify([{ value: '93' }], EVIDENCE), TypeError, 'claim 必须有 id');

  // --- M3 重试预算：默认 3，可配置；决策随 attempt 与上一轮结果变化 ---
  const statsBefore = service.getStats();
  const maxRetries = Number.isInteger(service.maxRetries) ? service.maxRetries : statsBefore.maxRetries;
  assert.equal(maxRetries, 3, '默认最大重试次数必须为 3');
  assert.equal(service.nextAttempt(0, { ok: false }), true, '首次失败后必须重试');
  assert.equal(service.nextAttempt(2, { ok: false }), true, '第 3 次尝试（Nmax=3）仍可重试');
  assert.equal(service.nextAttempt(maxRetries, { ok: false }), false, '到达 Nmax 后必须终止，不无限重试');
  assert.equal(service.nextAttempt(0, { ok: true }), false, '通过后必须立即停止重试');
  const statsAfter = service.getStats();
  assert.equal(diff(statsBefore, statsAfter, 'retries'), 3, '实际重试次数必须进入统计（3 次决策）');
  assert.ok(num(statsAfter.verifications) >= 6, '每轮校验必须累计（本轮已直接校验 6 次）');
  assert.ok(num(statsAfter.failed) >= 2, '失败轮次必须累计（捏造数字 + 标签不一致）');

  // --- M4 消融统计：启用校验 vs 跳过校验的通过率 ---
  const cmp = service.recordAblation([true, true, true, false], [true, false, false, false]);
  assert.equal(cmp.withVerifierRate, 0.75, '启用校验通过率必须按 3/4 计算');
  assert.equal(cmp.withoutVerifierRate, 0.25, '跳过校验通过率必须按 1/4 计算');
  assert.equal(cmp.delta, 0.5, '差值必须独立验算');
  const ablated = service.getStats().ablated;
  assert.ok(ablated && Array.isArray(ablated.withVerifier) && Array.isArray(ablated.withoutVerifier), 'getStats 必须暴露消融序列');
  assert.equal(ablated.withVerifier[ablated.withVerifier.length - 1], 0.75);
  assert.equal(ablated.withoutVerifier[ablated.withoutVerifier.length - 1], 0.25);

  const rec = lastVerifyRecord(service);
  assert.ok(rec && rec.result, '必须记录每轮校验结果');
  assert.equal(typeof rec.result.ok, 'boolean');
  assert.ok(rec.id && rec.at, '记录必须有标识与时间');

  // --- M2 真实会话事件驱动：原文来自 user/message，生成器输出来自 assistant/message ---
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', '必须能创建真实会话');

  const evBefore = service.getStats();
  session.append('user/message', userMessage('u-ev-1', EVIDENCE), { surfaceOp: 'append' });
  session.append(
    'assistant/message',
    assistantMessage('a-gen-1', JSON.stringify({ claims: CLAIMS_HALLUCINATED })),
    { surfaceOp: 'append' },
  );
  session.append('step/end', { turn: 0, step: 0 });
  const evAfter = service.getStats();
  assert.equal(
    diff(evBefore, evAfter, 'verifications'),
    1,
    '一个真实 step 必须且只能触发一次校验（真实事件 → 服务状态变化）',
  );
  assert.equal(diff(evBefore, evAfter, 'failed'), 1, '捏造数字的 step 必须计为失败轮次');
  const evRecord = lastVerifyRecord(service);
  assert.equal(evRecord.result.ok, false);
  assert.equal(evRecord.result.feedback[0].id, 's3', '事件路径的定位必须与直接调用一致');

  // 反例：同一生成器输出换成包含 76 的原文 → 通过（证明证据取自真实 user/message 正文）。
  const counterSession = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  counterSession.append('user/message', userMessage('u-ev-2', EVIDENCE_WITH_76), { surfaceOp: 'append' });
  counterSession.append(
    'assistant/message',
    assistantMessage('a-gen-2', JSON.stringify({ claims: CLAIMS_HALLUCINATED })),
    { surfaceOp: 'append' },
  );
  counterSession.append('step/end', { turn: 0, step: 1 });
  const counterRecord = lastVerifyRecord(service);
  assert.equal(counterRecord.result.ok, true, '原文含 76 时同一输出必须通过');

  // 边界：非 claims 正文不属于核对对象，不得计为证据缺失失败。
  const proseBefore = service.getStats();
  const proseSession = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  proseSession.append('user/message', userMessage('u-ev-3', EVIDENCE), { surfaceOp: 'append' });
  proseSession.append('assistant/message', assistantMessage('a-gen-3', '已完成本題評分，結果如上。'), { surfaceOp: 'append' });
  proseSession.append('step/end', { turn: 0, step: 2 });
  assert.equal(diff(proseBefore, service.getStats(), 'failed'), 0, '无 claims 的正文不得被判为证据缺失');
}

/** 场景二：全新真实 Profile 中的真实 Agent 回合（确定性模型响应）。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback');
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要真实 runTask');

  const service = ctx.reflect.get('acpVerifierService');
  assert.ok(service, '全新 Profile 中必须注册 acpVerifierService');
  assert.equal(typeof service.getStats, 'function');

  const bad = JSON.stringify({ claims: CLAIMS_HALLUCINATED });
  const good = JSON.stringify({ claims: CLAIMS_OK });
  const prompt =
    '以下是受試者的原始轉錄（唯一證據來源）：\n' +
    '受試者答 100 減 7 為 93，再減 7 為 84。\n' +
    '請輸出評分結果，格式為 JSON：{"claims":[{"id":"s1","value":"93"}]}';

  // --- A. 首轮捏造 → 校验失败 → 重试真实发生，并接受修正后的输出 ---
  const base = service.getStats();
  const retried = await runTask({ prompt, responses: [bad, good] });
  assert.equal(
    retried.requests.length,
    2,
    '首轮证据缺失必须驱动第二次真实模型请求（校验环确实决定了下一次模型调用），实际请求数 ' + retried.requests.length,
  );
  const afterRetry = service.getStats();
  assert.ok(diff(base, afterRetry, 'verifications') >= 2, '两轮都必须被校验并记录');
  assert.ok(diff(base, afterRetry, 'failed') >= 1, '首轮必须记为失败');
  assert.ok(diff(base, afterRetry, 'retries') >= 1, '实际重试次数必须进入统计');

  const retryRecord = lastVerifyRecord(service);
  assert.equal(retryRecord.result.ok, true, '重试后通过的轮次必须记录为通过');
  const retryFeedback = service
    .getRecords()
    .filter((r) => r && r.kind === 'verify' && r.result && r.result.ok === false)
    .pop();
  assert.ok(retryFeedback, '必须留下失败轮次的反馈记录');
  assert.equal(retryFeedback.result.feedback[0].id, 's3', '反馈必须定位到捏造的 claim');
  assert.ok(
    typeof retryFeedback.result.feedback[0].issues[0].suggestion === 'string' &&
      retryFeedback.result.feedback[0].issues[0].suggestion.trim().length > 0,
    '失败轮次必须带修正建议',
  );

  // 模型实际收到的第二轮上下文（仅读 messages[].content 的文本块）。
  const secondTexts = (retried.requests[1].messages || []).map((m) => textOf(m.content)).join('\n');
  assert.ok(secondTexts.length > 0, '第二轮请求必须携带模型可见正文');
  assert.ok(secondTexts.includes('s3') || secondTexts.includes('76'), '第二轮上下文必须包含上一轮被质疑的输出');

  // 会话持久化：最后提交的助手输出是修正版（不含 s3），证明重试改变了任务结果。
  const assistantTexts = retried.events
    .filter((e) => e && e.type === 'assistant/message')
    .map((e) => textOf(e.data && e.data.message && e.data.message.content));
  assert.ok(assistantTexts.length >= 1, '真实回合必须提交助手消息事件');
  const finalText = assistantTexts[assistantTexts.length - 1];
  assert.ok(finalText.includes('"s1"'), '最终接受的输出必须包含有据的 claim');
  assert.equal(finalText.includes('"s3"'), false, '最终接受的输出不得保留被校验拒绝的捏造 claim');

  // --- B. 首轮即通过 → 不得重试（反例：不能恒定重跑） ---
  const baseClean = service.getStats();
  const clean = await runTask({ prompt, responses: [good] });
  assert.equal(clean.requests.length, 1, '首轮通过时不得触发重试');
  assert.equal(diff(baseClean, service.getStats(), 'verifications'), 1, '单个 step 只校验一次');
  assert.equal(diff(baseClean, service.getStats(), 'failed'), 0);
  assert.equal(diff(baseClean, service.getStats(), 'retries'), 0, '通过后重试计数不得增加');

  // --- C. 持续失败 → 有界终止（默认 Nmax=3：最多 4 次请求后接受） ---
  const baseStuck = service.getStats();
  const stuck = await runTask({ prompt, responses: [bad, bad, bad, bad, bad] });
  assert.ok(stuck.requests.length >= 2, '持续失败时必须重试');
  assert.ok(
    stuck.requests.length <= 4,
    '默认 maxRetries=3 时必须终止循环（最多 4 次请求），实际请求数 ' + stuck.requests.length,
  );
  assert.ok(diff(baseStuck, service.getStats(), 'retries') <= 3, '重试次数不得超过配置上限');
  assert.ok(
    stuck.events.some((e) => e && e.type === 'assistant/message'),
    '达到上限后仍必须接受并提交结果（论文 §3.2.3：无论校验状态均接受）',
  );
}