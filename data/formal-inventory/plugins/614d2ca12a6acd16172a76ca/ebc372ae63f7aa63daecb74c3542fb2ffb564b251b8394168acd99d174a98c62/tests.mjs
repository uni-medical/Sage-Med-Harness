// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  name,
  inject,
  apply,
  normalizeProtocol,
  normalizeSegment,
  alignSegments,
  computeRuleReward,
  deriveSubScores,
  buildFeedbackReport,
  createEvaluationTool,
  REWARD_WEIGHTS,
  TOOL_NAME,
} from './index.mjs';

const PROTOCOL = [
  { id: 'seed', name: 'seed cells', expectedDurationSec: 60 },
  { id: 'virus', name: 'add lentivirus', expectedDurationSec: 30 },
];
const DIRTY = [
  { stepId: 'seed', startSec: 0, endSec: 60 },
  { stepId: 'virus', startSec: 60, endSec: 200, sterileBreach: true },
];
const CLEAN = [
  { stepId: 'seed', startSec: 0, endSec: 60 },
  { stepId: 'virus', startSec: 60, endSec: 90 },
];

function fakeCtx() {
  const provided = {};
  const handlers = [];
  const registered = [];
  return {
    provided,
    handlers,
    registered,
    provide: (key, value) => { provided[key] = value; },
    on: (event, fn) => { handlers.push({ evt: event, fn }); },
    tools: { register: (definition) => { registered.push(definition); return () => {}; } },
  };
}

test('exports name and inject', () => {
  assert.equal(name, 'labos-eval-feedback');
  assert.deepEqual(inject, ['tools']);
});

test('normalizeProtocol rejects non-array', () => {
  assert.throws(() => normalizeProtocol(null), TypeError);
  assert.throws(() => normalizeProtocol({}), TypeError);
});

test('normalizeProtocol fills defaults', () => {
  const p = normalizeProtocol([{ name: 'seed cells' }]);
  assert.equal(p[0].id, 'step-0');
  assert.equal(p[0].expectedDurationSec, null);
  assert.equal(p[0].critical, false);
});

test('normalizeSegment rejects bad times', () => {
  assert.throws(() => normalizeSegment({ startSec: 5, endSec: 1 }, 0), RangeError);
  assert.throws(() => normalizeSegment({ startSec: 'x', endSec: 1 }, 0), TypeError);
});

test('alignSegments matches by id and flags timing deviation', () => {
  const protocol = [{ id: 'a', name: 'incubate', expectedDurationSec: 100 }];
  const segments = [{ stepId: 'a', startSec: 0, endSec: 200 }];
  const r = alignSegments(protocol, segments);
  assert.equal(r.matched.length, 1);
  assert.equal(r.deviations.length, 1);
  assert.equal(r.deviations[0].type, 'timing-deviation');
});

test('alignSegments within tolerance has no deviation', () => {
  const protocol = [{ id: 'a', name: 'incubate', expectedDurationSec: 100 }];
  const segments = [{ stepId: 'a', startSec: 0, endSec: 110 }];
  const r = alignSegments(protocol, segments);
  assert.equal(r.deviations.length, 0);
});

test('alignSegments flags sterile breach and missing step', () => {
  const protocol = [
    { id: 'a', name: 'glove' },
    { id: 'b', name: 'pipette' },
  ];
  const segments = [{ stepId: 'a', startSec: 0, endSec: 10, sterileBreach: true }];
  const r = alignSegments(protocol, segments);
  const types = r.deviations.map((d) => d.type).sort();
  assert.deepEqual(types, ['missing-step', 'sterile-breach']);
});

test('alignSegments flags step-mismatch for unknown step', () => {
  const protocol = [{ id: 'a', name: 'glove' }];
  const segments = [{ stepId: 'zzz', startSec: 0, endSec: 5 }];
  const r = alignSegments(protocol, segments);
  assert.ok(r.deviations.some((d) => d.type === 'step-mismatch'));
  assert.ok(r.deviations.some((d) => d.type === 'missing-step'));
});

test('computeRuleReward validates range', () => {
  assert.throws(() => computeRuleReward({ proceduralAccuracy: 1.5, safetyCompliance: 1, detailLevel: 1 }), RangeError);
  assert.throws(() => computeRuleReward({ proceduralAccuracy: -0.1, safetyCompliance: 1, detailLevel: 1 }), RangeError);
  assert.throws(() => computeRuleReward({ proceduralAccuracy: NaN, safetyCompliance: 1, detailLevel: 1 }), RangeError);
  assert.throws(() => computeRuleReward({ proceduralAccuracy: 1, safetyCompliance: 1 }), RangeError);
});

test('computeRuleReward weighted sum', () => {
  const r = computeRuleReward({ proceduralAccuracy: 1, safetyCompliance: 1, detailLevel: 1 });
  assert.equal(r, 1);
  const r0 = computeRuleReward({ proceduralAccuracy: 0, safetyCompliance: 0, detailLevel: 0 });
  assert.equal(r0, 0);
  const half = computeRuleReward({ proceduralAccuracy: 0.5, safetyCompliance: 0.5, detailLevel: 0.5 });
  assert.equal(half, 0.5);
  assert.equal(REWARD_WEIGHTS.proceduralAccuracy + REWARD_WEIGHTS.safetyCompliance + REWARD_WEIGHTS.detailLevel, 1);
});

test('deriveSubScores on perfect run', () => {
  const protocol = [{ id: 'a', name: 'x' }, { id: 'b', name: 'y' }];
  const segments = [
    { stepId: 'a', startSec: 0, endSec: 5 },
    { stepId: 'b', startSec: 5, endSec: 10 },
  ];
  const r = alignSegments(protocol, segments);
  const s = deriveSubScores(r);
  assert.equal(s.proceduralAccuracy, 1);
  assert.equal(s.safetyCompliance, 1);
  assert.equal(s.detailLevel, 1);
});

test('buildFeedbackReport produces structured JSON with corrections', () => {
  const protocol = [{ id: 'a', name: 'glove' }];
  const segments = [{ stepId: 'a', startSec: 0, endSec: 5, sterileBreach: true }];
  const r = alignSegments(protocol, segments);
  const report = buildFeedbackReport(r, { sessionId: 's1', windowStartSec: 0, windowEndSec: 5 });
  assert.equal(report.schema, 'labosEvalFeedback/feedback/v1');
  assert.equal(report.sessionId, 's1');
  assert.equal(report.severity, 'high');
  assert.ok(report.corrections.length >= 1);
  assert.ok(report.corrections[0].hint.length > 0);
  assert.ok(report.scores.reward >= 0 && report.scores.reward <= 1);
});

test('dirty window yields weighted sub-scores and correction hints', () => {
  const service = apply(fakeCtx(), {});
  const report = service.evaluate({ protocol: PROTOCOL, segments: DIRTY, sessionId: 's1', windowStartSec: 0, windowEndSec: 200 });
  assert.equal(report.stepsMatched, 2);
  assert.equal(report.stepsTotal, 2);
  assert.deepEqual(report.deviations.map((d) => d.type).sort(), ['sterile-breach', 'timing-deviation']);
  assert.deepEqual(report.scores, { proceduralAccuracy: 1, safetyCompliance: 0.5, detailLevel: 0.5, reward: 0.75 });
  assert.ok(report.corrections.some((c) => /sterile|glove/i.test(c.hint)));
  assert.ok(report.corrections.some((c) => /time|incubat/i.test(c.hint)));
  assert.equal(report.severity, 'high');
  const clean = service.evaluate({ protocol: PROTOCOL, segments: CLEAN, sessionId: 's1' });
  assert.equal(clean.deviations.length, 0);
  assert.equal(clean.severity, 'none');
  assert.equal(clean.scores.reward, 1);
});

test('apply registers service, tool and session listener', () => {
  const ctx = fakeCtx();
  const svc = apply(ctx, {});
  assert.ok(ctx.provided.labosEvalFeedback);
  assert.equal(ctx.handlers[0].evt, 'session/event');
  assert.equal(typeof svc.windows, 'function');
  assert.equal(ctx.registered.length, 1);
  const tool = ctx.registered[0];
  assert.equal(tool.name, TOOL_NAME);
  assert.ok(tool.parameters.properties.protocol);
  assert.ok(tool.parameters.properties.segments);
  assert.ok(tool.parameters.required.includes('protocol'));
  assert.ok(tool.parameters.required.includes('segments'));

  // 真实事件形状：user/message 的 data 就是 UserMessage。
  ctx.handlers[0].fn({ id: 'sess-1' }, {
    type: 'user/message',
    data: { id: 'm1', role: 'user', content: [{ type: 'text', text: '检查手套' }], source: { kind: 'user' } },
  });
  const windows = svc.windows();
  assert.equal(windows.length, 1);
  assert.equal(windows[0].sessionId, 'sess-1');
  assert.ok(Number.isFinite(windows[0].at));

  ctx.handlers[0].fn({ id: 'sess-1' }, { type: 'step/end', data: { turn: 0, step: 0 } });
  assert.equal(svc.windows().length, 2);
});

test('evaluation tool submits to the same service using the calling agent session', async () => {
  const svc = apply(fakeCtx(), {});
  const tool = createEvaluationTool(svc);
  const report = await tool.execute(
    { protocol: PROTOCOL, segments: DIRTY, windowStartSec: 0, windowEndSec: 200 },
    { agent: { id: 'agent-session' } },
  );
  assert.equal(report.sessionId, 'agent-session');
  assert.equal(report.severity, 'high');
  assert.equal(svc.latest().sessionId, 'agent-session');
  assert.equal(svc.history().length, 1);
});

test('apply rejects missing ctx.on', () => {
  assert.throws(() => apply({ provide() {} }, {}), TypeError);
});

// ---------- 真实 DSH Profile 运行时检查 ----------
// 安装验证以 runtimeCheck(ctx, assert) 调用；不得依赖宿主未传入的 role 参数，
// 必须读取真实注册服务并驱动真实会话事件。
export async function runtimeCheck(ctx, assert) {
  let service;
  try {
    service = ctx.reflect.get('labosEvalFeedback');
  } catch (error) {
    assert.fail(`labosEvalFeedback must be readable through ctx.reflect.get: ${error && error.message ? error.message : error}`);
  }
  assert.ok(service, 'service labosEvalFeedback must be registered by the installed plugin');
  for (const method of ['evaluate', 'latest', 'history', 'reward', 'windows']) {
    assert.equal(typeof service[method], 'function', `labosEvalFeedback.${method}() must be host-readable`);
  }

  // 1) 模型可见工具已注册，schema 声明 protocol/segments 且二者必填。
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions) && definitions.length > 0, 'ctx.tools.definitions() must list registered tools');
  const tool = definitions.find((definition) => definition.name === TOOL_NAME);
  assert.ok(tool, `tool ${TOOL_NAME} must be registered`);
  assert.ok(tool.parameters && tool.parameters.properties, 'tool must declare a parameters schema');
  assert.ok(tool.parameters.properties.protocol, 'tool must declare protocol');
  assert.ok(tool.parameters.properties.segments, 'tool must declare segments');
  assert.ok(Array.isArray(tool.parameters.required), 'tool must declare top-level required');
  assert.ok(tool.parameters.required.includes('protocol'));
  assert.ok(tool.parameters.required.includes('segments'));

  // 2) 真实原生 session/event 订阅：append 合法 user/message 后窗口日志出现该会话。
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'real session store is required');
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && session.id && typeof session.append === 'function', 'real session with append must be created');
  const windowsBefore = service.windows();
  assert.ok(Array.isArray(windowsBefore), 'windows() must return an array');
  session.append(
    'user/message',
    {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: 'XR 观测窗口：检查手套并核对病毒孵育时长。' }],
      source: { kind: 'user' },
    },
    { surfaceOp: 'append' },
  );
  const windowsAfter = service.windows();
  assert.ok(windowsAfter.length > windowsBefore.length, 'session/event subscription must record appended user/message events');
  const linked = windowsAfter.filter((entry) => String(entry.sessionId) === String(session.id));
  assert.ok(linked.length >= 1, 'observed window must be associated with the real session id');
  assert.ok(Number.isFinite(Number(linked[linked.length - 1].at)), 'observed window must carry a finite timestamp');

  // 3) 脏窗口：两步匹配 + 无菌/时长偏差，独立推导 0.75。
  const dirty = service.evaluate({ protocol: PROTOCOL, segments: DIRTY, sessionId: session.id, windowStartSec: 0, windowEndSec: 200 });
  assert.equal(dirty.stepsMatched, 2);
  assert.equal(dirty.stepsTotal, 2);
  assert.equal(dirty.severity, 'high');
  assert.ok(dirty.deviations.some((d) => d.type === 'sterile-breach'));
  assert.ok(dirty.deviations.some((d) => d.type === 'timing-deviation'));
  assert.equal(dirty.corrections.length, 2);
  assert.deepEqual(dirty.scores, { proceduralAccuracy: 1, safetyCompliance: 0.5, detailLevel: 0.5, reward: 0.75 });
  assert.equal(service.latest().sessionId, session.id);

  // 4) 输入变化 → 输出变化；空输入是确定结果而非异常。
  const clean = service.evaluate({ protocol: PROTOCOL, segments: CLEAN, sessionId: session.id });
  assert.equal(clean.deviations.length, 0);
  assert.equal(clean.severity, 'none');
  assert.equal(clean.scores.reward, 1);
  const empty = service.evaluate({ protocol: [], segments: [] });
  assert.equal(empty.stepsMatched, 0);
  assert.equal(empty.stepsTotal, 0);
  assert.equal(empty.severity, 'none');
  assert.equal(empty.scores.reward, 1);

  // 5) 非法输入与奖励边界必须拒绝。
  assert.throws(() => service.evaluate({ protocol: null, segments: [] }), TypeError);
  assert.throws(() => service.evaluate({ protocol: [], segments: [{ startSec: 5, endSec: 1 }] }), RangeError);
  assert.throws(() => service.reward({ proceduralAccuracy: 1.5, safetyCompliance: 1, detailLevel: 1 }), RangeError);
  assert.throws(() => service.reward({ proceduralAccuracy: NaN, safetyCompliance: 1, detailLevel: 1 }), RangeError);
  assert.equal(service.reward({ proceduralAccuracy: 1, safetyCompliance: 0, detailLevel: 0 }), 0.5);

  // 6) history/latest 反映真实评价序列。
  assert.ok(service.history().length >= 3, 'history() must retain real evaluations');
  assert.equal(service.latest().stepsTotal, 0);

  return { reports: service.history().length, observedWindows: service.windows().length };
}