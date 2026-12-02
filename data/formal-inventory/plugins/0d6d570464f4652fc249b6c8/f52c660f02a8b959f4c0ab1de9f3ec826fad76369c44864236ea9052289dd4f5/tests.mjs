// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseReflection,
  parseReflectionOutput,
  normalizeMagnification,
  validateZoomRecommendation,
  parseMissingInfo,
  decideNextAction,
  createEvaluator,
  extractReflectionPayload,
  buildContinuationPrompt,
  textOfMessage,
  apply,
  name,
  inject,
} from './index.mjs';

const SERVICE_KEY = 'pathagentSelfReflect';

/** 构造原生 assistant/message 事件：反思由真实模型输出承载。 */
function assistantEvent(text, { role = 'assistant', kind = 'model', id = 'assistant-1' } = {}) {
  return {
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: {
        id,
        role,
        content: [{ type: 'text', text }],
        source: { kind, provider: 'deterministic-integration', model: 'deterministic-integration' },
      },
    },
  };
}

function noOutput() {
  return JSON.stringify({
    sufficient: 'No',
    prediction: 'Grade II/III',
    currentMagnification: '5x',
    missing_info: [
      {
        missing_info: 'Carcinoma',
        zoom_recommendation: 'Yes',
        'zoom to': '20x',
        location: [16016, 7240],
      },
    ],
  });
}

function applyWithFakes(options = {}) {
  const provided = new Map();
  const listeners = [];
  const followups = [];
  const agent = { status: 'idle', followup: (message) => followups.push(message) };
  const session = { id: 'session-1' };
  const agents = new Map([[session.id, agent]]);
  const ctx = {
    provide: (key, value) => provided.set(key, value),
    on: (eventName, listener, opts) => listeners.push({ eventName, listener, opts }),
    agents: { get: (id) => agents.get(id) },
  };
  const service = apply(ctx, options);
  return { provided, listeners, followups, agent, session, service };
}

test('parseReflection accepts plain JSON Yes', () => {
  assert.deepEqual(parseReflection('{"sufficient":"Yes"}'), { ok: true, sufficient: 'Yes' });
});

test('parseReflection accepts fenced JSON No', () => {
  assert.deepEqual(parseReflection('```json\n{"sufficient":"No"}\n```'), { ok: true, sufficient: 'No' });
});

test('parseReflection rejects non-JSON', () => {
  assert.equal(parseReflection('sufficient: yes').ok, false);
});

test('parseReflection rejects missing field', () => {
  assert.equal(parseReflection('{"answer":"x"}').ok, false);
});

test('parseReflection rejects invalid value', () => {
  assert.equal(parseReflection('{"sufficient":"maybe"}').ok, false);
});

test('parseReflection rejects non-string input', () => {
  assert.equal(parseReflection(null).ok, false);
});

test('parseReflectionOutput finds fenced reflection JSON in model prose', () => {
  const parsed = parseReflectionOutput('证据还不够。\n```json\n{"sufficient":"No","missing_info":[]}\n```\n请继续。');
  assert.equal(parsed.sufficient, 'No');
});

test('parseReflectionOutput finds the first reflection object inside prose', () => {
  const parsed = parseReflectionOutput('反思：{"sufficient":"Yes","prediction":"Grade III/III"} 结束。');
  assert.equal(parsed.sufficient, 'Yes');
  assert.equal(parsed.prediction, 'Grade III/III');
});

test('parseReflectionOutput refuses non-JSON and JSON without sufficient', () => {
  assert.equal(parseReflectionOutput('sufficient: yes'), null);
  assert.equal(parseReflectionOutput('{"answer":"A"}'), null);
  assert.equal(parseReflectionOutput(''), null);
});

test('normalizeMagnification handles variants', () => {
  assert.equal(normalizeMagnification('20x'), '20x');
  assert.equal(normalizeMagnification('20X'), '20x');
  assert.equal(normalizeMagnification('20×'), '20x');
  assert.equal(normalizeMagnification(40), '40x');
  assert.equal(normalizeMagnification('abc'), null);
  assert.equal(normalizeMagnification(-5), null);
});

test('validateZoomRecommendation requires higher magnification', () => {
  const ok = validateZoomRecommendation({ zoomTo: '20x', location: [10, 20] }, '5x');
  assert.equal(ok.ok, true);
  assert.equal(ok.zoomTo, '20x');
  const bad = validateZoomRecommendation({ zoomTo: '5x', location: [10, 20] }, '5x');
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'zoom-not-higher');
});

test('validateZoomRecommendation rejects bad location', () => {
  const r = validateZoomRecommendation({ zoomTo: '20x', location: [1] }, '5x');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'zoom-location-invalid');
});

test('parseMissingInfo parses array with zoom', () => {
  const raw = JSON.stringify([
    { missing_info: 'Carcinoma', 'zoom to': '20x', location: [16016, 7240], zoom_recommendation: 'Yes' },
    { missing_info: 'Tumor', zoom_recommendation: 'No' },
  ]);
  const r = parseMissingInfo(raw, '5x');
  assert.equal(r.ok, true);
  assert.equal(r.items.length, 2);
  assert.equal(r.items[0].wantsZoom, true);
  assert.equal(r.items[0].zoomTo, '20x');
  assert.equal(r.items[1].wantsZoom, false);
});

test('parseMissingInfo accepts a plain array payload', () => {
  const r = parseMissingInfo(
    [{ missing_info: 'Nuclei', 'zoom to': '10x', location: [8, 16], zoom_recommendation: 'Yes' }],
    '5x'
  );
  assert.equal(r.ok, true);
  assert.equal(r.items[0].zoomTo, '10x');
  assert.deepEqual(r.items[0].location, [8, 16]);
});

test('parseMissingInfo rejects empty text', () => {
  const r = parseMissingInfo(JSON.stringify([{ missing_info: '  ', zoom_recommendation: 'No' }]), '5x');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'missing-info-text-empty');
});

test('parseMissingInfo rejects zoom not higher', () => {
  const r = parseMissingInfo(
    JSON.stringify([{ missing_info: 'x', 'zoom to': '5x', location: [0, 0], zoom_recommendation: 'Yes' }]),
    '5x'
  );
  assert.equal(r.ok, false);
  assert.match(r.reason, /zoom-invalid/);
});

test('decideNextAction maps outcomes', () => {
  assert.equal(decideNextAction({ ok: true, sufficient: 'Yes' }, null), 'conclude');
  assert.equal(
    decideNextAction({ ok: true, sufficient: 'No' }, { ok: true, items: [{ wantsZoom: true }] }),
    'zoom'
  );
  assert.equal(
    decideNextAction({ ok: true, sufficient: 'No' }, { ok: true, items: [{ wantsZoom: false }] }),
    'explore'
  );
  assert.equal(decideNextAction({ ok: false }, null), 'explore');
});

test('createEvaluator terminates on sufficient', () => {
  const ev = createEvaluator({ maxRounds: 5 });
  const r1 = ev.record({ reflection: '{"sufficient":"No"}', missingInfo: '[]', currentMagnification: '5x' });
  assert.equal(r1.accepted, true);
  assert.equal(r1.terminated, false);
  const r2 = ev.record({ reflection: '{"sufficient":"Yes"}', prediction: 'Grade III/III' });
  assert.equal(r2.terminated, true);
  assert.equal(r2.stopReason, 'sufficient');
  const r3 = ev.record({ reflection: '{"sufficient":"Yes"}' });
  assert.equal(r3.accepted, false);
  assert.equal(r3.reason, 'already-terminated');
});

test('createEvaluator records prediction and keeps it in the snapshot', () => {
  const ev = createEvaluator();
  ev.record({ reflection: '{"sufficient":"No"}', prediction: 'Grade II/III', missingInfo: '[]' });
  const snap = ev.snapshot();
  assert.equal(snap.rounds[0].prediction, 'Grade II/III');
  assert.equal(snap.rounds[0].sufficient, 'No');
  assert.equal(snap.maxRounds, 5);
});

test('createEvaluator stops at maxRounds', () => {
  const ev = createEvaluator({ maxRounds: 2 });
  ev.record({ reflection: '{"sufficient":"No"}', missingInfo: '[]', currentMagnification: '5x' });
  const r = ev.record({ reflection: '{"sufficient":"No"}', missingInfo: '[]', currentMagnification: '5x' });
  assert.equal(r.terminated, true);
  assert.equal(r.stopReason, 'max-rounds');
  assert.equal(ev.snapshot().rounds.length, 2);
});

test('createEvaluator rejects non-object entry', () => {
  const ev = createEvaluator();
  assert.equal(ev.record(null).accepted, false);
});

test('createEvaluator never treats unparsable reflection as sufficient', () => {
  const ev = createEvaluator();
  ev.record({ reflection: 'sufficient: yes' });
  const snap = ev.snapshot();
  assert.equal(snap.terminated, false);
  assert.equal(snap.rounds[0].sufficient, null);
  assert.equal(snap.rounds[0].action, 'explore');
});

test('extractReflectionPayload reads real model output from assistant/message', () => {
  const payload = extractReflectionPayload(assistantEvent(noOutput()));
  assert.ok(payload, '真实模型反思必须被提取');
  assert.equal(payload.prediction, 'Grade II/III');
  assert.equal(payload.currentMagnification, '5x');
  const parsed = parseMissingInfo(payload.missingInfo, payload.currentMagnification);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.items[0].zoomTo, '20x');

  const decided = createEvaluator().record(payload);
  assert.equal(decided.record.action, 'zoom');
});

test('extractReflectionPayload ignores non-model, non-assistant and non-reflection events', () => {
  assert.equal(extractReflectionPayload({ type: 'step/start', data: {} }), null);
  assert.equal(
    extractReflectionPayload({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: noOutput() }] } }),
    null,
    '用户输入不得被当作反思'
  );
  assert.equal(
    extractReflectionPayload(assistantEvent(noOutput(), { kind: 'user' })),
    null,
    '非模型来源的 assistant 消息不得计入'
  );
  assert.equal(extractReflectionPayload(assistantEvent('I need more evidence.')), null);
  assert.equal(extractReflectionPayload(assistantEvent('{"answer":"A"}')), null);
});

test('textOfMessage joins text blocks only', () => {
  assert.equal(
    textOfMessage({ content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }] }),
    'a\nb'
  );
});

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
});

test('apply registers a global session observer and provides the evaluator service', () => {
  const { provided, listeners, service } = applyWithFakes({ maxRounds: 3 });
  assert.equal(provided.get(SERVICE_KEY), service);
  assert.equal(listeners[0].eventName, 'session/event');
  assert.deepEqual(listeners[0].opts, { global: true });
  assert.equal(service.snapshot().maxRounds, 3);
});

test('apply records a real model reflection event exactly once', () => {
  const { listeners, service } = applyWithFakes();
  listeners[0].listener({ id: 'session-1' }, assistantEvent(noOutput()));
  assert.equal(service.snapshot().rounds.length, 1);
  assert.equal(service.snapshot().rounds[0].action, 'zoom');
  assert.equal(service.snapshot().terminated, false);
});

test('apply delivers one real followup at the turn boundary for insufficient evidence', async () => {
  const { listeners, followups, session, service } = applyWithFakes();
  listeners[0].listener(session, assistantEvent(noOutput()));
  assert.equal(service.snapshot().rounds[0].action, 'zoom');
  assert.equal(followups.length, 0, '回合尚未结束时不得插入下一轮提示');

  listeners[0].listener(session, { type: 'step/end', data: {} });
  await Promise.resolve();
  assert.equal(followups.length, 1, '不足反馈应在回合边界交给原生 Agent 继续一轮');
  assert.equal(followups[0].role, 'user');
  assert.equal(followups[0].source.kind, 'user');
  assert.match(followups[0].content[0].text, /Carcinoma/);
  assert.match(followups[0].content[0].text, /20x \[16016,7240\]/);

  listeners[0].listener(session, { type: 'turn/end', data: {} });
  await Promise.resolve();
  assert.equal(followups.length, 1, '同一轮反馈不得在后续回合边界重复交付');
});

test('apply concludes on sufficient evidence and never drives another turn', async () => {
  const { listeners, followups, session, service } = applyWithFakes();
  listeners[0].listener(session, assistantEvent('```json\n{"sufficient":"Yes","prediction":"Grade III/III"}\n```'));
  assert.equal(service.snapshot().terminated, true);
  assert.match(String(service.snapshot().stopReason), /suffic/i);
  listeners[0].listener(session, { type: 'turn/end', data: {} });
  await Promise.resolve();
  assert.equal(followups.length, 0, '证据充分时不得再驱动下一轮');
});

test('apply stops driving once the round limit is reached', async () => {
  const { listeners, followups, session, service } = applyWithFakes({ maxRounds: 1 });
  listeners[0].listener(session, assistantEvent(noOutput()));
  assert.equal(service.snapshot().terminated, true);
  listeners[0].listener(session, { type: 'turn/end', data: {} });
  await Promise.resolve();
  assert.equal(followups.length, 0, '达到轮次上限终止后不得继续驱动');
});

test('apply does not continue when autoContinue is off', async () => {
  const { listeners, followups, session, service } = applyWithFakes({ autoContinue: false });
  listeners[0].listener(session, assistantEvent(noOutput()));
  listeners[0].listener(session, { type: 'turn/end', data: {} });
  await Promise.resolve();
  assert.equal(followups.length, 0, 'autoContinue:false 时只读不驱动');
  assert.equal(service.snapshot().rounds.length, 1, '关闭续轮后仍应记录评价轮次');
});

test('apply keeps the followup pending when no Agent is registered for the session', async () => {
  const { listeners, followups, session, service } = applyWithFakes();
  listeners[0].listener({ id: 'bare-session' }, assistantEvent(noOutput()));
  listeners[0].listener({ id: 'bare-session' }, { type: 'turn/end', data: {} });
  await Promise.resolve();
  assert.equal(followups.length, 0, '裸会话没有 Agent 时不交付');
  assert.equal(service.snapshot().rounds.length, 1);
  // 同一 Agent 会话的待交付反馈不受影响。
  listeners[0].listener(session, assistantEvent(noOutput(), { id: 'assistant-2' }));
  listeners[0].listener(session, { type: 'turn/end', data: {} });
  await Promise.resolve();
  assert.equal(followups.length, 1);
});

test('buildContinuationPrompt carries missing info and zoom advice', () => {
  const text = buildContinuationPrompt({
    round: 2,
    prediction: 'Grade II/III',
    action: 'zoom',
    missingInfo: [
      { missingInfo: 'Carcinoma', wantsZoom: true, zoomTo: '20x', location: [16016, 7240] },
      { missingInfo: 'Tumor', wantsZoom: false },
    ],
  });
  assert.match(text, /第 2 轮/);
  assert.match(text, /Grade II\/III/);
  assert.match(text, /Carcinoma/);
  assert.match(text, /20x \[16016,7240\]/);
  assert.match(text, /Tumor/);
  assert.match(text, /sufficient/);
});

test('buildContinuationPrompt asks for retrieval when no zoom advice', () => {
  const text = buildContinuationPrompt({
    round: 1,
    action: 'explore',
    missingInfo: [{ missingInfo: 'Nuclei', wantsZoom: false }],
  });
  assert.match(text, /补充检索缺失信息/);
  assert.doesNotMatch(text, /建议放大到/);
});

/**
 * 真实宿主自检：直接使用 CLI 传入的 ctx，通过 ctx.reflect.get 读取已激活的评价服务，
 * 由原生 ctx.sessions.create 创建真实会话并用 session.append 发布合法事件。
 * 不使用宿主不认识的自定义事件类型，不伪造模型请求。
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', '需要真实 DSH ctx');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', '需要真实 ctx.sessions.create');

  let service;
  try {
    service = ctx.reflect?.get?.(SERVICE_KEY);
  } catch {
    service = undefined;
  }
  assert.ok(service, '插件应通过 ctx.provide 暴露带 pathagent 前缀的评价服务');
  assert.equal(typeof service.record, 'function');
  assert.equal(typeof service.snapshot, 'function');
  assert.equal(typeof service.reset, 'function');

  service.reset();
  const initial = service.snapshot();
  assert.equal(initial.rounds.length, 0, '初始状态不得有轮次');
  assert.equal(initial.terminated, false, '初始状态不得终止');
  assert.equal(initial.stopReason, null, '初始状态不得有终止原因');
  assert.equal(initial.maxRounds, 5, '论文 T=5：默认最大轮次必须为 5');

  const cwd = process.cwd();
  const session = await ctx.sessions.create(undefined, { meta: { cwd } });
  assert.ok(session && typeof session.id === 'string', '真实会话必须有 id');
  assert.equal(session.header.cwd, cwd, '真实会话必须记录创建 cwd');

  // 真实 Session 追加一条普通用户输入（含反思式文本），不得计入评价轮次。
  const before = session.seq;
  session.append(
    'user/message',
    {
      id: 'runtime-probe-' + Date.now(),
      role: 'user',
      content: [{ type: 'text', text: '{"sufficient":"Yes"} 这不是模型反思，只是用户输入' }],
      source: { kind: 'user' },
    },
    { surfaceOp: 'append' }
  );
  assert.equal(session.seq, before + 1, '真实会话事件必须按 seq 单调追加');
  assert.equal(service.snapshot().rounds.length, 0, '用户输入不得计入评价轮次');

  // 1) 证据不足 + 有效放大：动作必须是 zoom，且缺失信息/倍数/位置被保留。
  const round1 = service.record({
    reflection: JSON.stringify({ sufficient: 'No' }),
    prediction: 'Grade II/III',
    currentMagnification: '5x',
    missingInfo: JSON.stringify([
      { missing_info: 'Carcinoma', zoom_recommendation: 'Yes', 'zoom to': '20x', location: [16016, 7240] },
      { missing_info: 'Tumor extent', zoom_recommendation: 'No' },
    ]),
  });
  assert.equal(round1.accepted, true, '证据不足反思必须被接受');
  assert.equal(round1.terminated, false, '单轮不足不得终止');
  const snap1 = service.snapshot();
  assert.equal(snap1.rounds.length, 1);
  assert.equal(snap1.rounds[0].sufficient, 'No');
  assert.equal(snap1.rounds[0].action, 'zoom', '有效放大建议必须驱动 zoom 动作');
  assert.equal(snap1.rounds[0].prediction, 'Grade II/III');
  assert.equal(snap1.rounds[0].missingInfo.length, 2, '缺失信息必须全部保留');
  assert.equal(snap1.rounds[0].missingInfo[0].missingInfo, 'Carcinoma');
  assert.equal(snap1.rounds[0].missingInfo[0].wantsZoom, true);
  assert.equal(snap1.rounds[0].missingInfo[0].zoomTo, '20x');
  assert.deepEqual(snap1.rounds[0].missingInfo[0].location, [16016, 7240]);
  assert.equal(snap1.rounds[0].missingInfo[1].wantsZoom, false);

  // 2) 充分（带 JSON 围栏）：以 conclude 终止；第一轮放大证据仍保留。
  const round2 = service.record({ reflection: '```json\n{"sufficient":"Yes"}\n```', prediction: 'Grade III/III' });
  assert.equal(round2.accepted, true);
  assert.equal(round2.terminated, true, '证据充分必须终止循环');
  const snap2 = service.snapshot();
  assert.equal(snap2.rounds.length, 2);
  assert.equal(snap2.rounds[1].action, 'conclude');
  assert.match(String(snap2.stopReason), /suffic/i, '终止原因必须表达证据充分');
  assert.deepEqual(snap2.rounds[0].missingInfo[0].location, [16016, 7240], '终止后放大证据必须保留');

  // 3) 终止后不得重启循环、不得追加轮次。
  const afterTermination = service.record({
    reflection: JSON.stringify({ sufficient: 'No' }),
    currentMagnification: '5x',
    missingInfo: JSON.stringify([{ missing_info: 'Carcinoma', zoom_recommendation: 'No' }]),
  });
  assert.equal(afterTermination.accepted, false, '终止后不得再接受反思');
  assert.equal(service.snapshot().rounds.length, 2, '终止后不得追加轮次');

  // 4) 上限 T=5：连续 7 次不足只记录 5 轮并以轮次上限终止。
  service.reset();
  for (let index = 0; index < 7; index += 1) {
    const result = service.record({
      reflection: JSON.stringify({ sufficient: 'No' }),
      currentMagnification: '5x',
      missingInfo: JSON.stringify([
        { missing_info: 'Carcinoma', zoom_recommendation: 'Yes', 'zoom to': '10x', location: [8, 16] },
      ]),
    });
    if (index < 5) {
      assert.equal(result.accepted, true, '上限内反思必须被接受: ' + (index + 1));
    } else {
      assert.equal(result.accepted, false, '达到 T=5 后第 ' + (index + 1) + ' 次不足不得再被接受');
      assert.match(String(result.reason), /terminat/i, '超限拒绝原因必须表达已终止');
    }
  }
  const capped = service.snapshot();
  assert.equal(capped.rounds.length, 5, '连续不足必须在上限 T=5 处停止');
  assert.equal(capped.terminated, true);
  assert.match(String(capped.stopReason), /max|round|limit|cap/i, '终止原因必须表达轮次上限');

  // 5) 反例：非 JSON 反思不得判为充分或终止。
  service.reset();
  let negative = service.record({ reflection: 'sufficient: yes', prediction: 'Grade II/III' });
  assert.equal(negative.accepted, true);
  assert.equal(negative.record.sufficient, null, '非 JSON 反思不得产生 Yes/No 结论');
  assert.equal(negative.record.action, 'explore', '无法解析的反思必须退化为 explore');
  assert.equal(service.snapshot().terminated, false);

  // 6) 反例：放大倍数不严格更高 / 位置不是二维有限数 -> explore 且不保留缺失信息。
  service.reset();
  negative = service.record({
    reflection: JSON.stringify({ sufficient: 'No' }),
    currentMagnification: '5x',
    missingInfo: JSON.stringify([
      { missing_info: 'Carcinoma', zoom_recommendation: 'Yes', 'zoom to': '5x', location: [16016, 7240] },
    ]),
  });
  assert.equal(negative.record.action, 'explore', '不更高的放大建议不得产生 zoom');
  assert.equal(negative.record.missingInfo.length, 0);
  assert.ok(negative.record.missingInfoReason, '非法放大必须给出原因');

  negative = service.record({
    reflection: JSON.stringify({ sufficient: 'No' }),
    currentMagnification: '5x',
    missingInfo: JSON.stringify([
      { missing_info: 'Carcinoma', zoom_recommendation: 'Yes', 'zoom to': '20x', location: [1] },
    ]),
  });
  assert.equal(negative.record.action, 'explore', '非法位置不得产生 zoom');
  assert.equal(negative.record.missingInfo.length, 0);

  // 7) 边界：5x -> 10x 合法 zoom；Yes 即使携带放大建议也必须 conclude。
  service.reset();
  negative = service.record({
    reflection: JSON.stringify({ sufficient: 'No' }),
    currentMagnification: '5x',
    missingInfo: JSON.stringify([
      { missing_info: 'Carcinoma', zoom_recommendation: 'Yes', 'zoom to': '10x', location: [8, 16] },
    ]),
  });
  assert.equal(negative.record.action, 'zoom', '严格更高的放大是合法边界');
  assert.equal(negative.record.missingInfo[0].zoomTo, '10x');
  assert.deepEqual(negative.record.missingInfo[0].location, [8, 16]);

  service.reset();
  const exclusive = service.record({
    reflection: JSON.stringify({ sufficient: 'Yes' }),
    currentMagnification: '5x',
    missingInfo: JSON.stringify([
      { missing_info: 'Carcinoma', zoom_recommendation: 'Yes', 'zoom to': '20x', location: [16016, 7240] },
    ]),
  });
  assert.equal(exclusive.record.action, 'conclude', 'Yes 必须优先 conclude');
  assert.equal(exclusive.record.missingInfo.length, 0, '充分时不得把放大建议当作缺失信息');

  service.reset();
}