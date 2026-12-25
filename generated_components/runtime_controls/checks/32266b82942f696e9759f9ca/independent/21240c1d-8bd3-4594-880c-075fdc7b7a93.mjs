// 独立 ESM 验收模块：evaluation-feedback (eval-feedback-auditor)
// 仅使用原生 JavaScript 与宿主注入的 ctx/assert/runTask

const AUDIT_TAGS = [
  'unsupported-prediction',
  'missing-active-rule-risk',
  'protocol-contradiction',
  'state-transition-inconsistent',
];

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function parseMaybe(raw) {
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  return raw;
}

// 解码工具消息内容：仅处理已知包装层数，不再递归剥 .value
function unwrapMessage(raw) {
  if (Array.isArray(raw) && raw.length && typeof raw[0]?.text === 'string') {
    return parseMaybe(raw[0].text);
  }
  if (typeof raw === 'string') return parseMaybe(raw);
  if (raw && typeof raw.content === 'string') return parseMaybe(raw.content);
  if (raw && Array.isArray(raw.content) && raw.content.length && typeof raw.content[0]?.text === 'string') {
    return parseMaybe(raw.content[0].text);
  }
  return raw;
}

async function executeSingle(ctx, name, args, agent) {
  const callId = 'evf-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
    ...(agent ? { agent } : {}),
  });
  const hit = batch && Array.isArray(batch.results) ? batch.results.find(r => r.callId === callId) : null;
  if (!hit) return null;
  return hit.result;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  // 1) 工具注册核对（公开接口名严格取自 indexMjs）
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions must be an array');
  const names = defs.map(d => d && d.name);
  assert.ok(names.includes('evfBackAuditSubmit'), 'evfBackAuditSubmit must be registered');
  assert.ok(names.includes('evfBackAuditInspect'), 'evfBackAuditInspect must be registered');
  assert.ok(names.includes('evfBackStateStep'), 'evfBackStateStep must be registered');

  const svc = ctx.reflect.get('evfBackAuditService');
  assert.ok(svc, 'evfBackAuditService must be registered');

  const activeRules = ['r-hipotension-laktate', 'r-recovery-prefusion'];

  // 2) 正常路径：协议引用落在激活规则集，风险数字在 [0,1]，应 PASS
  //    推导（原文 Auditor 校验）：risks {vasopressor-support:0.9} 属允许目标且 [0,1]；引用 r-hipotension-laktate ∈ activeRules => 通过
  const submitSid = 'evfBack-submit-' + globalThis.crypto.randomUUID();
  const rPos = await executeSingle(ctx, 'evfBackAuditSubmit', {
    sessionId: submitSid,
    activeRuleIds: activeRules,
    candidate: {
      risks: { 'vasopressor-support': 0.9 },
      protocolCiations: [{ ruleId: 'r-hipotension-laktate' }],
      confidence: 0.9,
    },
  });
  assert.ok(rPos, 'submit tool must return a result');
  assert.equal(rPos.isError, false, rPos.error && rPos.error.message);
  assert.equal(rPos.value.passed, true, 'valid candidate osition should PASS');
  assert.deepEqual(rPos.value.tags, []);

  // 3) 拒绝路径：协议引用不在激活规则集 + 置信低于阈值触发 fallback
  //    推导：ruleId=r-not-active ∉ activeRules => missing-active-rule-risk；confidence 0.3 < 0.8 => fallbackTriggered
  const failSid = 'evfBack-fail-' + globalThis.crypto.randomUUID();
  const rFail = await executeSingle(ctx, 'evfBackAuditSubmit', {
    sessionId: failSid,
    activeRuleIds: activeRules,
    candidate: {
      risks: { 'vasopressor-support': 0.9 },
      protocolCiations: [{ ruleId: 'r-not-active' }],
      confidence: 0.3,
      highConfidenceRisks: { 'vasopressor-support': 0.8 },
    },
  });
  assert.ok(rFail);
  assert.equal(rFail.isError, false, rFail.error && rFail.error.message);
  assert.equal(rFail.value.passed, false, 'unactivated citation must FAIL');
  assert.ok(Array.isArray(rFail.value.tags) && rFail.value.tags.includes('missing-active-rule-risk'));
  assert.ok(AUDIT_TAGS.includes(rFail.value.tags[0]));
  assert.equal(rFail.value.fallbackTriggered, true, 'low confidence must trigger fallback');
  assert.equal(rFail.value.highConfidenceOnly, true, 'fallback must restrict to high-confidence outputs');

  // 4) 拒绝路径：不支持预测 + 协议矛盾（越界）
  //    推导：unknown-target 不在允许目标集 => unsupported-prediction；inflam.9 > max 0.5 => protocol-contradiction
  const rTag = await executeSingle(ctx, 'evfBackAuditSubmit', {
    sessionId: 'evfBack-tag-' + globalThis.crypto.randomUUID(),
    activeRuleIds: activeRules,
    transitionRules: { hemo: { rising: true, falling: true }, inflam: { rising: true, falling: true, max: 0.5 } },
    candidate: {
      risks: { 'unknown-target': 0.5 },
      protocolCiations: [],
      stateBefore: { inflam: 0.3 },
      stateAfter: { inflam: 0.9 },
      confidence: 0.9,
    },
  });
  assert.equal(rTag.isError, false, rTag.error && rTag.error.message);
  assert.equal(rTag.value.passed, false);
  assert.ok(rTag.value.tags.includes('unsupported-prediction'), 'unknown target must be unsupported-prediction');
  assert.ok(rTag.value.tags.includes('protocol-contradiction'), 'out-of-bounds state must be protocol-contradiction');

  // 5) 读取最近裁定：经 Inspect 工具与只读服务一致
  const rInspect = await executeSingle(ctx, 'evfBackAuditInspect', { sessionId: failSid });
  assert.ok(rInspect);
  assert.equal(rInspect.isError, false, rInspect.error && rInspect.error.message);
  assert.equal(rInspect.value.passed, false);
  assert.ok(rInspect.value.tags.includes('missing-active-rule-risk'));

  const service = svc();
  const last = service.getLast(failSid);
  assert.ok(last, 'service must expose last audit of session');
  assert.equal(last.passed, false);
  assert.deepEqual(last.tags, rFail.value.tags);
  const hist = service.getHistory(failSid);
  assert.ok(Array.isArray(hist) && hist.length === 1, 'history must hold exactly one record for this session');

  // 6) 边界：不存在的会话读取应返回 found:false
  const rInspectMiss = await executeSingle(ctx, 'evfBackAuditInspect', {
    sessionId: 'evfBack-missing-' + globalThis.crypto.randomUUID(),
  });
  assert.equal(rInspectMiss.isError, false, rInspectMiss.error && rInspectMiss.error.message);
  assert.equal(rInspectMiss.value.found, false);

  // 7) 保守状态推进：失败时上升被上限截断（默认 conservativeUpwardCeil = 0.15）
  //    推导：hemo 0.2 -> 提议 0.9，失败限幅 0.15 => 期望 0.35
  const rState = await executeSingle(ctx, 'evfBackStateStep', {
    sessionId: failSid,
    passed: false,
    stateBefore: { hemo: 0.2 },
    proposedAfter: { hemo: 0.9 },
  });
  assert.equal(rState.isError, false, rState.error && rState.error.message);
  assert.ok(isObject(rState.value.state), 'state step must return state object');
  assert.ok(Math.abs(rState.value.state.hemo - 0.35) < 1e-9, 'upward rise must be capped to +0.15 on audit failure');
  // 下降不受限：0.4 -> 0.1 应原样 -> 0.1
  const rFall = await executeSingle(ctx, 'evfBackStateStep', {
    sessionId: failSid,
    passed: false,
    stateBefore: { hemo: 0.4 },
    proposedAfter: { hemo: 0.1 },
  });
  assert.ok(Math.abs(rFall.value.state.hemo - 0.1) < 1e-9, 'downward transition should keep proposed value');

  // 8) 连续两次审计失败进入有界回退（原文：two consecutive audit failures）
  const fbSid = 'evfFallback-' + globalThis.crypto.randomUUID();
  const one = await executeSingle(ctx, 'evfBackAuditSubmit', {
    sessionId: fbSid,
    activeRuleIds: activeRules,
    candidate: { risks: { 'vasopressor-support': 0.5 }, protocolCiations: [{ ruleId: 'r-x' }], confidence: 0.9 },
  });
  assert.equal(one.value.passed, false);
  assert.equal(one.value.fallbackTriggered, false, 'first failure must not yet fallback');
  const two = await executeSingle(ctx, 'evfBackAuditSubmit', {
    sessionId: fbSid,
    activeRuleIds: activeRules,
    candidate: { risks: { 'vasopressor-support': 0.5 }, protocolCiations: [{ ruleId: 'r-y' }], confidence: 0.9 },
  });
  assert.equal(two.value.passed, false);
  assert.equal(two.value.fallbackTriggered, true, 'second consecutive failure must trigger bounded fallback');
  assert.equal(two.value.highConfidenceOnly, true);

  // 9) 系统提示组装：失败反馈分段含审计标识与纠正要求
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(isObject(assembled) && Array.isArray(assembled.sections), 'systemPrompt.assemble must return aggregate sections');
  const joined = JSON.stringify(assembled.sections);
  assert.ok(joined.includes('eval-feedback-auditor'), 'audit feedback section content must be observable');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const activeRules = ['r-hipotension-laktate', 'r-recovery-prefusion'];
  const sid = 'evfInt-session-' + globalThis.crypto.randomUUID();

  // 真实回合：一轮提交一个不合规候选（引用未激活规则），应收到 PASS/FAIL 与标签
  const result = await runTask({
    prompt: '提交候选诊断输出进行协议-状态一致性与安全审计，并根据纠正反馈决定下一步。',
    responses: [
      {
        tool: 'evfBackAuditSubmit',
        arguments: {
          sessionId: sid,
          activeRuleIds: activeRules,
          candidate: {
            risks: { 'vasopressor-support': 0.92 },
            protocolCiations: [{ ruleId: 'r-not-in-active-set' }],
            stateBefore: { hemo: 0.4 },
            stateAfter: { hemo: 0.6 },
            confidence: 0.95,
          },
        },
      },
      '完成确认。',
    ],
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(result.requests.length >= 2, 'tool round must produce at least two requests');

  // 按 callId -> toolCallId 精确关联
  const call = result.events.find(e => e.type === 'tool/call' && e.data && e.data.callId);
  assert.ok(call && call.data.callId, 'tool/call event with callId must exist');
  const message = result.events.find(e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'tool/result must be linked by toolCallId');
  assert.notEqual(message.isError, true, 'tool execution must not be a protocol error');

  // 独立推导：引用 r-not-in-active-set ∉ activeRules => missing-active-rule-risk => FAIL
  const payload = unwrapMessage(message.content);
  assert.ok(payload && typeof payload === 'object', 'tool payload must decode to an object');
  assert.equal(payload.passed, false, 'unactivated citation must fail audit in real round');
  assert.ok(Array.isArray(payload.tags) && payload.tags.includes('missing-active-rule-risk'));

  // 经只读服务核对同一会话记录被真实写入
  const svc = ctx.reflect.get('evfBackAuditService');
  assert.ok(svc, 'evfBackAuditService must be registered');
  const last = svc().getLast(sid);
  assert.ok(last, 'real round failure feedback must land in session audit store');
  assert.equal(last.passed, false);

  // 真实回合后系统提示组装应携带失败反馈分段（分段名与内容可观测）
  const assembledBeforeNext = await ctx.systemPrompt.assemble({ session: { id: sid } });
  const promptText = JSON.stringify(assembledBeforeNext);
  assert.ok(promptText.includes('eval-feedback-auditor'), 'system prompt assembly must carry audit feedback after real round');
}

export const testFns = { unwrapMessage, AUDIT_TAGS };
