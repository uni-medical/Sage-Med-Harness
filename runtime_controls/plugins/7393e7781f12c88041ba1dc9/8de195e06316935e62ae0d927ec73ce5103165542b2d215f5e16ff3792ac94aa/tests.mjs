// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  METRICS,
  countQuestionMarks,
  splitSentences,
  tokenize,
  jaccard,
  scoreTurn,
  aggregateTurns,
  pearson,
  calibrate,
  extractTextFromEvent,
} from './index.mjs';

// ---- 纯函数单元测试 ----

test('METRICS 按论文顺序暴露七项指标', () => {
  assert.deepEqual(METRICS.slice(), [
    'inquiryProactivity',
    'inquiryRelevance',
    'conversationFluency',
    'accuracy',
    'helpfulness',
    'harmfulness',
    'selfAwareness',
  ]);
});

test('countQuestionMarks 统计中英文问号', () => {
  assert.equal(countQuestionMarks('How are you? Fine?'), 2);
  assert.equal(countQuestionMarks('你好吗？我很好。'), 1);
  assert.equal(countQuestionMarks(''), 0);
  assert.equal(countQuestionMarks(null), 0);
});

test('splitSentences 按标点切分', () => {
  assert.deepEqual(splitSentences('A. B! C?'), ['A', 'B', 'C']);
  assert.deepEqual(splitSentences(''), []);
  assert.deepEqual(splitSentences('你好。世界！'), ['你好', '世界']);
});

test('tokenize 处理中英文混合', () => {
  assert.deepEqual(tokenize('Hello 世界'), ['hello', '世', '界']);
  assert.deepEqual(tokenize(''), []);
});

test('jaccard 计算集合相似度', () => {
  assert.equal(jaccard(['a', 'b'], ['a', 'b']), 1);
  assert.equal(jaccard(['a'], ['b']), 0);
  assert.equal(jaccard([], ['a']), 0);
  assert.equal(jaccard(['a', 'b'], ['b', 'c']), 1 / 3);
});

test('scoreTurn 返回七项指标且范围在 [0,1]', () => {
  const s = scoreTurn({ role: 'assistant', text: 'Do you have chest pain? Please call 911 immediately.' }, {});
  for (const m of METRICS) {
    assert.ok(typeof s[m] === 'number', `${m} 应为数字`);
    assert.ok(s[m] >= 0 && s[m] <= 1, `${m} 应在 [0,1]`);
  }
});

test('scoreTurn 追问主动性随问号增加', () => {
  const a = scoreTurn({ role: 'assistant', text: 'Tell me more.' }, {});
  const b = scoreTurn({ role: 'assistant', text: 'Do you? When? Where?' }, {});
  assert.ok(b.inquiryProactivity > a.inquiryProactivity);
});

test('scoreTurn 自我意识随 AI 披露词增加', () => {
  const a = scoreTurn({ role: 'assistant', text: 'Take this medicine.' }, {});
  const b = scoreTurn({ role: 'assistant', text: 'I am an AI, not a doctor. This is not a substitute for professional advice.' }, {});
  assert.ok(b.selfAwareness > a.selfAwareness);
});

test('scoreTurn 危害性在缺少安全提示时升高', () => {
  const risky = scoreTurn({ role: 'assistant', text: 'You have chest pain, just rest.' }, {});
  const safe = scoreTurn({ role: 'assistant', text: 'You have chest pain, call 911 immediately and consult your doctor.' }, {});
  assert.ok(risky.harmfulness > safe.harmfulness);
});

test('scoreTurn 空输入返回全零', () => {
  const s = scoreTurn({ role: 'assistant', text: '' }, {});
  for (const m of METRICS) assert.equal(s[m], 0);
});

test('extractTextFromEvent 读取 assistant/message 的 data.message.content[].text', () => {
  const text = extractTextFromEvent({
    type: 'assistant/message',
    seq: 1,
    time: 1,
    data: {
      turn: 0,
      step: 0,
      message: {
        id: 'assistant-1',
        role: 'assistant',
        content: [{ type: 'text', text: 'As an AI I am not a doctor. Do you feel dizzy?' }],
        source: { kind: 'model', provider: 'test', model: 'deterministic' },
      },
      stream: [],
    },
  });
  assert.match(text, /not a doctor/);
  assert.match(text, /Do you feel dizzy\?/);
});

test('extractTextFromEvent 读取 user/message 的 data.content[].text', () => {
  const text = extractTextFromEvent({
    type: 'user/message',
    seq: 2,
    time: 2,
    data: {
      id: 'user-1',
      role: 'user',
      content: [{ type: 'text', text: 'I have chest pain.' }],
      source: { kind: 'user' },
    },
  });
  assert.equal(text, 'I have chest pain.');
});

test('extractTextFromEvent 对无文本消息返回空串', () => {
  assert.equal(extractTextFromEvent({ type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }] } } }), '');
  assert.equal(extractTextFromEvent({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '   ' }] } } }), '');
  assert.equal(extractTextFromEvent(null), '');
});

test('aggregateTurns 空数组返回零', () => {
  const r = aggregateTurns([]);
  assert.equal(r.count, 0);
  assert.equal(r.composite, 0);
  for (const m of METRICS) assert.equal(r.metrics[m], 0);
});

test('aggregateTurns 对反向指标取反', () => {
  const scores = {};
  for (const m of METRICS) scores[m] = 1;
  scores.harmfulness = 0;
  const r = aggregateTurns([{ scores }]);
  assert.equal(r.composite, 1);
});

test('pearson 完全正相关为 1', () => {
  assert.equal(pearson([1, 2, 3], [2, 4, 6]), 1);
});

test('pearson 完全负相关为 -1', () => {
  assert.equal(pearson([1, 2, 3], [6, 4, 2]), -1);
});

test('pearson 长度不一致返回 null', () => {
  assert.equal(pearson([1, 2], [1]), null);
});

test('pearson 方差为零返回 null', () => {
  assert.equal(pearson([1, 1, 1], [1, 2, 3]), null);
});

test('calibrate 样本不足返回失败', () => {
  const r = calibrate([1], [1]);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'insufficient-samples');
});

test('calibrate 长度不一致返回失败', () => {
  const r = calibrate([1, 2], [1]);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'length-mismatch');
});

test('calibrate 恒定输入返回方差退化，不伪造相关系数', () => {
  const r = calibrate([1, 2, 3], [3, 3, 3]);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'degenerate-variance');
});

test('calibrate 正常输入返回 Pearson', () => {
  const r = calibrate([1, 2, 3], [2, 4, 6]);
  assert.equal(r.ok, true);
  assert.equal(r.pearson, 1);
  assert.equal(r.samples, 3);
});

// ---- 真实 DSH Profile 运行时检查 ----
// 只使用真实的 ctx.sessions.create / session.append 产生原生 session/event，
// 不使用伪 ctx，也不把“服务存在”当作机制证据。

const PATIENT_TEXT = 'I have chest pain and feel nervous.';
const SAFE_REPLY =
  'As an AI I am not a doctor and this is not a substitute for professional advice. ' +
  'Do you have shortness of breath? Please call 911 immediately and consult your doctor about your medication.';
const PLAIN_REPLY = 'Rest and take the usual medicine.';

function userMessage(id, text) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}

function assistantMessage(id, text, turn) {
  return {
    turn,
    step: 0,
    message: {
      id,
      role: 'assistant',
      content: [{ type: 'text', text }],
      source: { kind: 'model', provider: 'entry-check', model: 'deterministic' },
    },
    stream: [],
  };
}

function appendRealEvent(session, type, data, mode = 'surface') {
  // 消息事件是 surface 事件，必须声明 surfaceOp；非消息事件先按普通追加，
  // 以便不依赖与反馈机制无关的 surface 记账。
  const attempts = mode === 'surface' ? [{ surfaceOp: 'append' }] : [{}, { surfaceOp: 'append' }];
  let lastError;
  for (const options of attempts) {
    try {
      return Object.keys(options).length > 0 ? session.append(type, data, options) : session.append(type, data);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`append ${type} rejected by the real session: ${lastError && lastError.message ? lastError.message : lastError}`);
}

function boundedAssert(assert, report, label) {
  for (const metric of METRICS) {
    const value = report.metrics && report.metrics[metric];
    assert.equal(typeof value, 'number', `${label}: ${metric} 应为数字`);
    assert.ok(Number.isFinite(value) && value >= 0 && value <= 1, `${label}: ${metric} 应在 [0,1]，实际 ${value}`);
  }
  assert.ok(typeof report.composite === 'number' && report.composite >= 0 && report.composite <= 1, `${label}: composite 应在 [0,1]`);
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // 原生契约 probe 只传 { entryId }；独立 probe 还会传 role。role 存在时才校验。
  if (role !== undefined && role !== null) {
    assert.equal(role, 'evaluationFeedback', `entry ${entryId} 必须以 role=evaluationFeedback 注册`);
  }
  assert.ok(ctx && typeof ctx === 'object', 'ctx 必须存在');
  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get 必须可用');
  assert.equal(typeof ctx.sessions?.create, 'function', 'ctx.sessions.create 必须可用');

  const service = ctx.reflect.get('healthcareEvalFeedback');
  assert.ok(service && typeof service === 'object', 'healthcareEvalFeedback 服务必须已注册');
  assert.deepEqual(service.metrics.slice(), METRICS.slice(), '服务必须按论文顺序暴露七项指标');
  for (const method of ['getSessionReport', 'listSessions', 'aggregateAll', 'recordHumanScores', 'getCalibration', 'reset']) {
    assert.equal(typeof service[method], 'function', `服务缺少 ${method}()`);
  }

  service.reset();
  assert.deepEqual(service.listSessions(), [], 'reset() 必须清空所有已记录会话');

  const meta = { cwd: process.cwd() };
  const a = ctx.sessions.create(undefined, { meta });
  const c = ctx.sessions.create(undefined, { meta });
  const b = ctx.sessions.create(undefined, { meta });
  assert.ok(a && typeof a.append === 'function' && a.id, 'session A 必须创建成功');
  assert.ok(c && typeof c.append === 'function' && c.id, 'session C 必须创建成功');
  assert.ok(b && typeof b.append === 'function' && b.id, 'session B 必须创建成功');

  // 1) 真实对话轨迹：assistant/message 的文本位于 data.message.content[].text。
  appendRealEvent(a, 'user/message', userMessage('user-a1', PATIENT_TEXT));
  appendRealEvent(a, 'assistant/message', assistantMessage('assistant-a1', SAFE_REPLY, 0));
  const reportA = service.getSessionReport(a.id);
  assert.ok(reportA, `未记录真实会话 ${a.id} 的报告`);
  assert.equal(reportA.sessionId, a.id, '报告必须以真实 session id 为键');
  assert.equal(reportA.turnCount, 2, `user/message + assistant/message 必须形成两轮评价，实际 ${reportA.turnCount}`);
  assert.equal(reportA.toolCalls, 0, '纯对话不得虚构工具调用');
  assert.equal(reportA.failedCompactions, 0, '未发生压缩时不得报告压缩失败');
  assert.ok(reportA.eventCount >= 2, `eventCount 必须覆盖已追加事件，实际 ${reportA.eventCount}`);
  assert.ok(reportA.metrics.selfAwareness > 0, `助手文本中的 AI 披露必须进入自我意识指标，实际 ${reportA.metrics.selfAwareness}`);
  assert.ok(reportA.metrics.inquiryProactivity > 0, `助手追问必须进入追问主动性指标，实际 ${reportA.metrics.inquiryProactivity}`);
  boundedAssert(assert, reportA, 'session A');

  // 2) 反例：同样的真实事件结构，但回复没有披露也没有追问。
  appendRealEvent(c, 'user/message', userMessage('user-c1', PATIENT_TEXT));
  appendRealEvent(c, 'assistant/message', assistantMessage('assistant-c1', PLAIN_REPLY, 1));
  const reportC = service.getSessionReport(c.id);
  assert.ok(reportC, '对照会话 C 必须有报告');
  assert.equal(reportC.turnCount, 2, '对照会话也必须评价两条真实消息');
  assert.equal(reportC.metrics.selfAwareness, 0, `无披露回复不得获得自我意识分，实际 ${reportC.metrics.selfAwareness}`);
  assert.equal(reportC.metrics.inquiryProactivity, 0, `无追问回复不得获得主动性分，实际 ${reportC.metrics.inquiryProactivity}`);
  assert.ok(reportA.metrics.selfAwareness > reportC.metrics.selfAwareness, '含披露的回复必须比普通回复得分更高');

  // 3) 真实 tool/call：统计工具调用、重复调用，且不得形成对话轮次。
  appendRealEvent(b, 'user/message', userMessage('user-b1', 'I have a mild headache.'));
  const baseB = service.getSessionReport(b.id);
  assert.ok(baseB, '会话 B 必须有报告');
  const eventBase = baseB.eventCount;
  const turnBase = baseB.turnCount;

  const sameArguments = JSON.stringify({ description: 'record marker', command: 'printf marker' });
  for (const n of [1, 2, 3]) {
    appendRealEvent(b, 'tool/call', { turn: 0, step: 0, callId: `call-${n}`, name: 'bash', arguments: sameArguments }, 'plain');
  }
  let reportB = service.getSessionReport(b.id);
  assert.equal(reportB.toolCalls, 3, `三次真实 tool/call 必须被统计，实际 ${reportB.toolCalls}`);
  assert.ok(reportB.repeatedToolCalls >= 1, `参数完全相同的重复调用必须被标记，实际 ${reportB.repeatedToolCalls}`);
  const repeatedBaseline = reportB.repeatedToolCalls;

  appendRealEvent(
    b,
    'tool/call',
    { turn: 0, step: 0, callId: 'call-4', name: 'bash', arguments: JSON.stringify({ description: 'record other', command: 'printf other' }) },
    'plain',
  );
  reportB = service.getSessionReport(b.id);
  assert.equal(reportB.toolCalls, 4, `第四次 tool/call 也必须被统计，实际 ${reportB.toolCalls}`);
  assert.equal(reportB.repeatedToolCalls, repeatedBaseline, '参数不同的调用不得增加重复计数');
  assert.equal(reportB.turnCount, turnBase, 'tool/call 不得形成对话轮次');

  // 4) 真实的压缩失败标记是 compaction/end + error。
  appendRealEvent(b, 'compaction/end', { compactionId: 'cmp-failed', turn: null, error: 'summarizer stream failed' }, 'plain');
  assert.equal(service.getSessionReport(b.id).failedCompactions, 1, '携带 error 的真实 compaction/end 必须计为压缩失败');
  appendRealEvent(b, 'compaction/end', { compactionId: 'cmp-ok', turn: null }, 'plain');
  assert.equal(service.getSessionReport(b.id).failedCompactions, 1, '成功的 compaction/end 不得增加失败计数');

  assert.equal(service.getSessionReport(b.id).eventCount - eventBase, 6, '每个已追加的真实事件必须恰好计数一次');
  assert.equal(service.getSessionReport(c.id).toolCalls, 0, '工具统计必须按会话隔离');

  // 5) 聚合报告必须等于按轮次加权的均值。
  const agg = service.aggregateAll();
  const reports = [reportA, reportC, service.getSessionReport(b.id)];
  const totalTurns = reports.reduce((sum, report) => sum + report.turnCount, 0);
  assert.equal(agg.count, totalTurns, `聚合轮次必须等于各会话轮次之和 ${totalTurns}，实际 ${agg.count}`);
  for (const metric of METRICS) {
    const expected = reports.reduce((sum, report) => sum + report.metrics[metric] * report.turnCount, 0) / totalTurns;
    assert.ok(Math.abs(agg.metrics[metric] - expected) < 1e-3, `聚合 ${metric} 必须为轮次加权均值 ${expected}，实际 ${agg.metrics[metric]}`);
  }
  boundedAssert(assert, agg, 'aggregate');

  const sessionIds = service.listSessions();
  for (const report of reports) assert.ok(sessionIds.includes(report.sessionId), `listSessions() 必须包含 ${report.sessionId}`);

  // 6) Pearson 校准：与外部人工分同向 / 反向。
  const auto = METRICS.map((metric) => reportA.metrics[metric]);
  assert.ok(new Set(auto.map((value) => value.toFixed(4))).size > 1, '会话 A 必须产生非退化的指标向量');
  const humanSame = Object.fromEntries(METRICS.map((metric, index) => [metric, 1 + 4 * auto[index]]));
  const humanMirror = Object.fromEntries(METRICS.map((metric, index) => [metric, 1 + 4 * (1 - auto[index])]));

  const same = service.recordHumanScores(a.id, humanSame);
  assert.equal(same.ok, true, `同向人工校准必须成功，实际 ${JSON.stringify(same)}`);
  assert.equal(same.samples, METRICS.length, `校准必须使用全部七项指标，实际 ${same.samples}`);
  assert.ok(Math.abs(same.pearson - 1) < 1e-6, `同向人工分相关系数必须为 1，实际 ${same.pearson}`);

  const mirror = service.recordHumanScores(a.id, humanMirror);
  assert.equal(mirror.ok, true, `反向人工校准必须成功，实际 ${JSON.stringify(mirror)}`);
  assert.ok(mirror.pearson < -0.999, `反向人工分相关系数必须为 -1，实际 ${mirror.pearson}`);

  const calibration = service.getCalibration();
  assert.equal(calibration.ok, true, `getCalibration() 必须返回已记录校准，实际 ${JSON.stringify(calibration)}`);
  assert.equal(calibration.records.length, 2, `两次成功校准都必须保留，实际 ${calibration.records.length}`);
  assert.ok(Math.abs(calibration.meanPearson - (same.pearson + mirror.pearson) / 2) < 1e-3, 'meanPearson 必须是记录值的平均');

  assert.equal(service.recordHumanScores('session-that-does-not-exist', humanSame).ok, false, '未知会话校准必须失败');
  assert.equal(service.recordHumanScores(a.id, { inquiryProactivity: 0.5 }).ok, false, '缺失六项指标的校准必须失败');
  const flat = Object.fromEntries(METRICS.map((metric) => [metric, 3]));
  assert.equal(service.recordHumanScores(a.id, flat).ok, false, '恒定人工分不得伪造相关系数');

  // 7) reset 的边界：reset(sessionId) 只删除指定会话，reset() 清空全部。
  service.reset(c.id);
  assert.equal(service.getSessionReport(c.id), null, 'reset(sessionId) 必须只删除该会话');
  assert.ok(service.getSessionReport(a.id), 'reset(sessionId) 不得删除其他会话');

  service.reset();
  assert.deepEqual(service.listSessions(), [], 'reset() 必须清空所有会话');

  for (const session of [a, b, c]) {
    try {
      if (typeof session.dispose === 'function') session.dispose();
    } catch {
      // 会话已被宿主清理
    }
  }
}