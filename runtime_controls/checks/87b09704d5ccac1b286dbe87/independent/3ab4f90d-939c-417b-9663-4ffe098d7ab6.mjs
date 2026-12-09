// LOCKED: false
/**
 * 独立验收：Planner–Auditor 编排扩展（论文 §2.2–2.3 的确定性审计、覆盖门、再生决策、
 * 高置信度缓冲与可见管线状态）。只通过当前 ctx 中真实注册的服务和真实 Agent 回合验证，
 * 不导入插件源码、不复用自测、不伪造 ctx。
 */

const SERVICE = 'plannerAuditorPipeline';
const SECTION = 'plannerAuditorPipeline.state';
const CATEGORIES = ['follow_up', 'medication_reconciliation', 'patient_education', 'symptom_monitoring'];

function textBlocks(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const block of content) {
    if (typeof block === 'string') out.push(block);
    else if (block && typeof block === 'object') {
      if (typeof block.text === 'string') out.push(block.text);
      else if (typeof block.content === 'string') out.push(block.content);
    }
  }
  return out;
}

/** 只读取模型可见消息的文本块，不递归收集整个对象中的字符串。 */
function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  return messages.map((m) => textBlocks(m && m.content).join('\n')).join('\n');
}

/** 先在原文中分行，再规范化所选行，避免把整段折叠成一行后取证。 */
function firstLine(text, prefix) {
  const lines = String(text == null ? '' : text).split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith(prefix)) return trimmed;
  }
  return null;
}

function requireService(ctx, assert) {
  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc === 'object', 'prefixed orchestration service ' + SERVICE + ' must be registered');
  for (const fn of ['summarizeSnapshot', 'buildPlannerContext', 'normalizePlan', 'coverageOf', 'decideNextStep', 'recordEpisode', 'drainBuffer', 'render']) {
    assert.equal(typeof svc[fn], 'function', 'service.' + fn + ' must be callable');
  }
  return svc;
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration');
  const svc = requireService(ctx, assert);

  // 覆盖门：四类必需动作，别名归一化后仍须全齐
  assert.equal(svc.requiredCategories.join(','), CATEGORIES.join(','));
  const full = { confidence: 0.4, actions: CATEGORIES.map((t) => ({ type: t, details: 'plan for ' + t })) };
  const partial = { confidence: 0.9, actions: [{ type: 'follow_up', details: 'clinic follow-up in 7 days' }] };

  const fullCov = svc.coverageOf(full.actions);
  assert.equal(fullCov.coverageAll, true);
  assert.equal(fullCov.missing.length, 0);

  const aliasPlan = svc.normalizePlan({
    confidence: '0.5',
    actions: [
      { type: 'Follow-Up', details: 'a' },
      { type: 'meds', details: 'b' },
      { type: 'Patient Education', details: 'c' },
      { type: 'monitoring', details: 'd', deadline_hours: '48' }
    ]
  });
  assert.equal(aliasPlan.ok, true);
  assert.equal(svc.coverageOf(aliasPlan.actions).coverageAll, true);
  assert.equal(aliasPlan.actions[3].deadline_hours, 48);

  const badPlan = svc.normalizePlan({ confidence: 2, actions: [{ type: 'billing', details: '' }] });
  assert.equal(badPlan.ok, false);
  assert.equal(badPlan.confidence, null);
  assert.ok(badPlan.errors.length >= 2, 'malformed plan must report its errors, got ' + JSON.stringify(badPlan.errors));
  const badDecision = svc.decideNextStep({
    plan: { confidence: 2, actions: [{ type: 'billing', details: 'x' }] },
    enableSelfImprove: true,
    regenerationsUsed: 0,
    maxRegenerations: 2
  });
  assert.equal(badDecision.coverageAll, false);
  assert.equal(badDecision.highConfidence, false);
  assert.equal(badDecision.bufferFlag, false);
  assert.ok(badDecision.planErrors.length >= 1, 'invalid action type must be reported as a plan error');

  // 决策：覆盖完整即接受
  const accepted = svc.decideNextStep({ plan: full, enableSelfImprove: true, regenerationsUsed: 0, maxRegenerations: 2 });
  assert.equal(accepted.decision, 'accept');
  assert.equal(accepted.bufferFlag, false);

  // 决策：覆盖缺失 + 自我改进开启且预算未用尽 -> 本轮内再生
  const regen = svc.decideNextStep({ plan: partial, enableSelfImprove: true, regenerationsUsed: 0, maxRegenerations: 2 });
  assert.equal(regen.decision, 'regenerate');
  assert.equal(regen.missing.join(','), 'medication_reconciliation,patient_education,symptom_monitoring');
  assert.equal(regen.bufferFlag, true);
  const regenSecond = svc.decideNextStep({ plan: partial, enableSelfImprove: true, regenerationsUsed: 1, maxRegenerations: 2 });
  assert.equal(regenSecond.decision, 'regenerate');
  // 停止条件：预算用尽或未开启 -> 标记，不再再生
  const exhausted = svc.decideNextStep({ plan: partial, enableSelfImprove: true, regenerationsUsed: 2, maxRegenerations: 2 });
  assert.equal(exhausted.decision, 'flag');
  assert.equal(exhausted.bufferFlag, true);
  const zeroBudget = svc.decideNextStep({ plan: partial, enableSelfImprove: true, regenerationsUsed: 0, maxRegenerations: 0 });
  assert.equal(zeroBudget.decision, 'flag');
  const disabled = svc.decideNextStep({ plan: partial, enableSelfImprove: false, regenerationsUsed: 0, maxRegenerations: 2 });
  assert.equal(disabled.decision, 'flag');

  // 高置信度阈值边界：>=0.8 才进入缓冲
  const atThreshold = svc.decideNextStep({ plan: { confidence: 0.8, actions: partial.actions }, enableSelfImprove: false, regenerationsUsed: 0, maxRegenerations: 0, confidenceThreshold: 0.8 });
  assert.equal(atThreshold.highConfidence, true);
  assert.equal(atThreshold.bufferFlag, true);
  const belowThreshold = svc.decideNextStep({ plan: { confidence: 0.79, actions: partial.actions }, enableSelfImprove: false, regenerationsUsed: 0, maxRegenerations: 0, confidenceThreshold: 0.8 });
  assert.equal(belowThreshold.highConfidence, false);
  assert.equal(belowThreshold.bufferFlag, false);
  const raisedThreshold = svc.decideNextStep({ plan: { confidence: 0.9, actions: partial.actions }, enableSelfImprove: false, regenerationsUsed: 0, maxRegenerations: 0, confidenceThreshold: 0.95 });
  assert.equal(raisedThreshold.bufferFlag, false);

  // 缓冲生命周期必须与真实状态和可见提示一致
  const ep0 = svc.state.episodes;
  const buf0 = svc.state.buffer.length;
  const rec1 = svc.recordEpisode({ plan: partial, guidelines: ['GD-1'], snapshot: { conditions: ['CHF'], medications: ['furosemide'] } });
  assert.equal(svc.state.episodes, ep0 + 1);
  assert.equal(svc.state.buffer.length, buf0 + 1);
  assert.equal(rec1.bufferSize, buf0 + 1);
  assert.equal(firstLine(svc.render(), 'episodes='), 'episodes=' + (ep0 + 1));

  const rec2 = svc.recordEpisode({ plan: { confidence: 0.4, actions: partial.actions }, snapshot: { conditions: ['CHF'] } });
  assert.equal(rec2.decision.bufferFlag, false, 'low-confidence miss must not be buffered');
  assert.equal(svc.state.buffer.length, buf0 + 1);

  const rec3 = svc.recordEpisode({ plan: full, snapshot: { conditions: ['CHF'] } });
  assert.equal(rec3.decision.decision, 'accept');
  assert.equal(svc.state.buffer.length, buf0 + 1);

  const assembled1 = await ctx.systemPrompt.assemble({});
  const section1 = (Array.isArray(assembled1.sections) ? assembled1.sections : []).find((s) => s && s.name === SECTION);
  assert.ok(section1, 'prefixed prompt section ' + SECTION + ' must appear in the real assembled prompt');
  assert.equal(typeof section1.text, 'string');
  assert.equal(firstLine(section1.text, 'episodes='), 'episodes=' + (ep0 + 3));
  assert.equal(firstLine(section1.text, 'buffered='), 'buffered=' + (buf0 + 1));
  assert.equal(firstLine(section1.text, 'lastDecision='), 'lastDecision=accept');
  assert.equal(firstLine(section1.text, 'lastCoverageAll='), 'lastCoverageAll=true');
  assert.equal(firstLine(section1.text, 'lastMissing='), null);

  // 同一条目、不同审计输入 -> 可见提示状态随之变化
  const rec4 = svc.recordEpisode({ plan: partial, snapshot: { conditions: ['CHF'] } });
  assert.equal(svc.state.episodes, ep0 + 4);
  assert.equal(svc.state.buffer.length, buf0 + 2);
  const assembled2 = await ctx.systemPrompt.assemble({});
  const section2 = (Array.isArray(assembled2.sections) ? assembled2.sections : []).find((s) => s && s.name === SECTION);
  assert.ok(section2, 'pipeline section must still be present after state change');
  assert.equal(firstLine(section2.text, 'episodes='), 'episodes=' + (ep0 + 4));
  assert.equal(firstLine(section2.text, 'buffered='), 'buffered=' + (buf0 + 2));
  assert.equal(firstLine(section2.text, 'lastCoverageAll='), 'lastCoverageAll=false');
  assert.equal(firstLine(section2.text, 'lastMissing='), 'lastMissing=medication_reconciliation,patient_education,symptom_monitoring');
  assert.match(firstLine(section2.text, 'lastDecision='), /^lastDecision=(regenerate|flag)$/);
  assert.ok(section1.text !== section2.text, 'prompt state must change when the audited plan changes');
  assert.equal(rec4.decision.coverageAll, false);

  // 缓冲重放后清空，可见状态同步
  const drained = svc.drainBuffer();
  assert.ok(Array.isArray(drained), 'drainBuffer must return the buffered episodes');
  assert.equal(drained.length, buf0 + 2);
  assert.equal(svc.state.buffer.length, 0);
  const assembled3 = await ctx.systemPrompt.assemble({});
  const section3 = (Array.isArray(assembled3.sections) ? assembled3.sections : []).find((s) => s && s.name === SECTION);
  assert.ok(section3);
  assert.equal(firstLine(section3.text, 'buffered='), 'buffered=0');
  assert.equal(firstLine(section3.text, 'lastCoverageAll='), 'lastCoverageAll=false');

  // 快照确定性展平与可选指南合并（服务面，供宿主在计划前使用）
  const snapshot = { patientId: 'p-1', conditions: ['CHF'], medications: ['furosemide'], observations: ['BP 110/70'], procedures: [], encounters: [] };
  const sum1 = svc.summarizeSnapshot(snapshot);
  const sum2 = svc.summarizeSnapshot(snapshot);
  assert.equal(sum1.ok, true);
  assert.equal(sum1.text, sum2.text);
  assert.equal(sum1.empty, false);
  assert.equal(sum1.counts.conditions, 1);
  assert.equal(sum1.counts.medications, 1);
  assert.match(sum1.text, /Active conditions: CHF/);
  assert.equal(svc.summarizeSnapshot({}).empty, true);

  const noGuide = svc.buildPlannerContext({ snapshotText: sum1.text });
  const withGuide = svc.buildPlannerContext({ snapshotText: sum1.text, guidelines: ['GD-1: early follow-up'], priorPlan: partial });
  assert.match(withGuide, /GUIDELINE SNIPPETS/);
  assert.match(withGuide, /\[1\] GD-1: early follow-up/);
  assert.match(withGuide, /PRIOR DRAFT/);
  assert.match(withGuide, /REQUIRED CATEGORIES: follow_up, medication_reconciliation, patient_education, symptom_monitoring/);
  assert.equal(noGuide.includes('GUIDELINE SNIPPETS'), false);
  assert.ok(noGuide !== withGuide);
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration');
  const svc = requireService(ctx, assert);
  let phaseOne = null;
  let phaseOneText = null;

  // 阶段一：高置信度、覆盖不足的计划 -> 审计要求再生/标记、缓冲，且状态必须进入真实模型请求
  const first = await runTask({
    prompt: '为测试患者起草出院计划草稿，并说明审计状态。',
    responses: ['已记录审计状态：覆盖不完整，将补齐缺失类别。'],
    before(agent) {
      assert.ok(agent && agent.session, 'before must receive the real Agent');
      const incomplete = { confidence: 0.92, actions: [{ type: 'follow_up', details: 'clinic follow-up in 7 days' }] };
      const decision = svc.decideNextStep({ plan: incomplete, enableSelfImprove: true, regenerationsUsed: 0, maxRegenerations: 1 });
      assert.equal(decision.coverageAll, false);
      assert.equal(decision.decision, 'regenerate');
      assert.equal(decision.bufferFlag, true);
      const rec = svc.recordEpisode({ plan: incomplete, guidelines: ['GD: early follow-up'], snapshot: { conditions: ['CHF'], medications: ['furosemide'] } });
      assert.equal(rec.decision.coverageAll, false);
      phaseOne = { episodes: svc.state.episodes, buffered: svc.state.buffer.length };
      assert.ok(phaseOne.buffered >= 1, 'high-confidence coverage failure must be buffered');
    },
    after(agent, result) {
      assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, 'runTask must expose real model requests');
      assert.ok(Array.isArray(result.events) && result.events.length >= 1, 'runTask must expose real session events');
      const text = requestText(result.requests[result.requests.length - 1]);
      assert.equal(firstLine(text, 'episodes='), 'episodes=' + phaseOne.episodes);
      assert.equal(firstLine(text, 'buffered='), 'buffered=' + phaseOne.buffered);
      assert.equal(firstLine(text, 'lastCoverageAll='), 'lastCoverageAll=false');
      assert.equal(firstLine(text, 'lastMissing='), 'lastMissing=medication_reconciliation,patient_education,symptom_monitoring');
      assert.match(firstLine(text, 'lastDecision='), /^lastDecision=(regenerate|flag)$/);
      const assistant = result.events.filter((e) => e && e.type === 'assistant/message');
      assert.ok(assistant.length >= 1, 'the real turn produced an assistant message');
      phaseOneText = text;
    }
  });
  assert.ok(first.requests.length >= 1);

  // 阶段二：缓冲重放清空 + 覆盖完整的计划 -> 接受，模型可见状态随之改变
  let phaseTwo = null;
  await runTask({
    prompt: '复核补齐后的出院计划并确认审计状态。',
    responses: ['四类覆盖已齐全，审计状态为接受。'],
    before(agent) {
      assert.ok(agent && agent.session, 'before must receive the real Agent');
      const drained = svc.drainBuffer();
      assert.ok(Array.isArray(drained), 'drainBuffer must expose the replay batch');
      const complete = { confidence: 0.6, actions: CATEGORIES.map((t) => ({ type: t, details: 'plan for ' + t })) };
      const rec = svc.recordEpisode({ plan: complete, snapshot: { conditions: ['CHF'] } });
      assert.equal(rec.decision.coverageAll, true);
      assert.equal(rec.decision.decision, 'accept');
      phaseTwo = { episodes: svc.state.episodes, buffered: svc.state.buffer.length };
      assert.equal(phaseTwo.buffered, 0, 'buffer must be empty after drain and a complete plan');
    },
    after(agent, result) {
      const text = requestText(result.requests[result.requests.length - 1]);
      assert.equal(firstLine(text, 'episodes='), 'episodes=' + phaseTwo.episodes);
      assert.equal(firstLine(text, 'buffered='), 'buffered=0');
      assert.equal(firstLine(text, 'lastCoverageAll='), 'lastCoverageAll=true');
      assert.equal(firstLine(text, 'lastDecision='), 'lastDecision=accept');
      assert.equal(firstLine(text, 'lastMissing='), null);
      assert.ok(phaseOneText !== text, 'different audit inputs must produce different model-visible pipeline state');
      const assistant = result.events.filter((e) => e && e.type === 'assistant/message');
      assert.ok(assistant.length >= 1, 'the real turn produced an assistant message');
    }
  });

  // 服务面复核：同一真实服务在集成回合后仍保持可调用的判定入口
  const afterCheck = svc.decideNextStep({ plan: { confidence: 0.9, actions: [{ type: 'follow_up', details: 'x' }] }, enableSelfImprove: true, regenerationsUsed: 0, maxRegenerations: 1 });
  assert.equal(afterCheck.decision, 'regenerate');
}