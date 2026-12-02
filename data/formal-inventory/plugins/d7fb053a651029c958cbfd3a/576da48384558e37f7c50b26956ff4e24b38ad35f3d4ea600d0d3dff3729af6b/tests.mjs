// LOCKED: false
// LOCKED: false
// 两层测试：
// 1. node:test 纯函数测试：判定规则、配置合并、注册行为（不依赖宿主）。
// 2. 导出的 runtimeCheck(ctx, assert)：在真实宿主上下文里验证服务、Prompt 上下文
//    物化与真实会话事件通道，不创建假 ctx。

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  apply,
  createEvaluator,
  evaluateProgress,
  meetsTarget,
  regressionAmount,
  resolveConfig,
  DEFAULT_CONFIG,
} from './index.mjs';

const SERVICE_KEY = 'autodnaFeedback';
const CONTEXT_NAME = 'autodna-feedback-evaluator:last-verdict';
const OBSERVATION_EVENT = 'autodna-feedback/observation';
const PREFIX = 'autodna-feedback-evaluator:';

const YIELD = { key: 'yield', direction: 'maximize', target: 98, tolerance: 0 };
const TIME = { key: 'time', direction: 'minimize', target: 60, tolerance: 0 };
const CONFIG = { objectives: [YIELD, TIME], maxRounds: 10, regressionTolerance: 0 };

const metValue = (o, margin = 1) => (o.direction === 'maximize' ? o.target + margin : o.target - margin);
const unmetValue = (o, margin = 1) => (o.direction === 'maximize' ? o.target - margin : o.target + margin);
const degrade = (o, value, drop) => (o.direction === 'maximize' ? value - drop : value + drop);
const toleranceOf = (o) => (Number.isFinite(o.tolerance) && o.tolerance >= 0 ? o.tolerance : 0);
const countOccurrences = (haystack, needle) => haystack.split(needle).length - 1;
const isClose = (a, b, eps = 1e-9) => typeof a === 'number' && Math.abs(a - b) <= eps;

// ---------------------------------------------------------------- 纯函数测试

test('meetsTarget 尊重方向，并拒绝非法输入', () => {
  assert.equal(meetsTarget(YIELD, 98), true);
  assert.equal(meetsTarget(YIELD, 97.9), false);
  assert.equal(meetsTarget(TIME, 60), true);
  assert.equal(meetsTarget(TIME, 60.1), false);
  assert.throws(() => meetsTarget(YIELD, 'nope'), TypeError);
  assert.throws(() => meetsTarget(YIELD, NaN), TypeError);
  assert.throws(() => meetsTarget({ key: 'x', direction: 'sideways', target: 1 }, 1), TypeError);
  assert.throws(() => meetsTarget(null, 1), TypeError);
});

test('regressionAmount 正值表示劣化', () => {
  assert.equal(regressionAmount(YIELD, 100, 99.5), 0.5);
  assert.equal(regressionAmount(YIELD, 99, 100), -1);
  assert.equal(regressionAmount(TIME, 60, 61), 1);
  assert.equal(regressionAmount(TIME, 61, 60), -1);
  assert.throws(() => regressionAmount(YIELD, undefined, 1), TypeError);
});

test('没有观测时给出 no-observations 判定，而不是凭空推进', () => {
  const verdict = evaluateProgress(CONFIG, []);
  assert.equal(verdict.action, 'continue');
  assert.equal(verdict.reason, 'no-observations');
  assert.equal(verdict.activeObjective, 'yield');
  assert.equal(typeof verdict.hypothesis, 'string');
  assert.ok(verdict.hypothesis.length > 0);
  assert.deepEqual(verdict.metObjectives, []);
});

test('首个目标未达标时保持 continue 并给出差距', () => {
  const verdict = evaluateProgress(CONFIG, [{ round: 0, values: { yield: 97 } }]);
  assert.equal(verdict.action, 'continue');
  assert.equal(verdict.reason, 'below-target');
  assert.equal(verdict.activeObjective, 'yield');
  assert.equal(verdict.gap, 1);
  assert.deepEqual(verdict.metObjectives, []);
});

test('首个目标达标后推进到下一个目标', () => {
  const verdict = evaluateProgress(CONFIG, [{ round: 0, values: { yield: 99, time: 61 } }]);
  assert.equal(verdict.action, 'advance');
  assert.equal(verdict.reason, 'below-target');
  assert.equal(verdict.activeObjective, 'time');
  assert.equal(verdict.gap, 1);
  assert.deepEqual(verdict.metObjectives, ['yield']);
});

test('全部目标达标即停止', () => {
  const verdict = evaluateProgress(CONFIG, [{ round: 0, values: { yield: 99, time: 59 } }]);
  assert.equal(verdict.action, 'stop');
  assert.equal(verdict.reason, 'all-targets-met');
  assert.equal(verdict.activeObjective, null);
  assert.equal(verdict.hypothesis, null);
  assert.deepEqual(verdict.metObjectives, ['yield', 'time']);
});

test('先前目标劣化超过容差即停止并记录回退', () => {
  const verdict = evaluateProgress(CONFIG, [
    { round: 0, values: { yield: 100, time: 61 } },
    { round: 1, values: { yield: 99.5, time: 61 } },
  ]);
  assert.equal(verdict.action, 'stop');
  assert.equal(verdict.reason, 'regression');
  assert.equal(verdict.regressions.length, 1);
  assert.equal(verdict.regressions[0].key, 'yield');
  assert.ok(isClose(verdict.regressions[0].drop, 0.5));
  assert.equal(verdict.hypothesis, null);
});

test('劣化不超过容差时不算回退', () => {
  const verdict = evaluateProgress(CONFIG, [
    { round: 0, values: { yield: 100, time: 61 } },
    { round: 1, values: { yield: 100, time: 61 } },
  ]);
  assert.notEqual(verdict.reason, 'regression');
  assert.equal(verdict.action, 'advance');
  assert.deepEqual(verdict.regressions, []);
});

test('目标自身容差与全局容差叠加', () => {
  const tolerant = { objectives: [{ ...YIELD, tolerance: 0.5 }, TIME], maxRounds: 10, regressionTolerance: 0.25 };
  const beyond = evaluateProgress(tolerant, [
    { round: 0, values: { yield: 100, time: 61 } },
    { round: 1, values: { yield: 99.2, time: 61 } },
  ]);
  assert.equal(beyond.reason, 'regression', 'drop 0.8 超过允许值 0.75 才停止');
  assert.ok(isClose(beyond.regressions[0].allowed, 0.75));
  const stillFine = evaluateProgress(tolerant, [
    { round: 0, values: { yield: 100, time: 61 } },
    { round: 1, values: { yield: 100 - 0.75, time: 61 } },
  ]);
  assert.notEqual(stillFine.reason, 'regression');
});

test('达到 maxRounds 时停止，即使仍有目标未达标', () => {
  const verdict = evaluateProgress(CONFIG, [{ round: 10, values: { yield: 90 } }]);
  assert.equal(verdict.action, 'stop');
  assert.equal(verdict.reason, 'max-rounds');
  assert.equal(verdict.activeObjective, 'yield');
});

test('缺失测量被记为未达标而不是失败', () => {
  const verdict = evaluateProgress(CONFIG, [{ round: 0, values: { time: 61 } }]);
  assert.equal(verdict.reason, 'missing-measurement');
  assert.equal(verdict.activeObjective, 'yield');
  assert.equal(verdict.gap, null);
});

test('非法配置仍然报错，不被默认值掩盖', () => {
  assert.throws(() => evaluateProgress({ objectives: [] }, []), /non-empty array/);
  assert.throws(() => evaluateProgress({ objectives: [{ key: 'x', direction: 'up', target: 1 }] }, []), TypeError);
  assert.throws(() => evaluateProgress({ objectives: [YIELD], maxRounds: 0 }, []), TypeError);
  assert.throws(() => evaluateProgress({ objectives: [YIELD], regressionTolerance: -1 }, []), TypeError);
  assert.throws(() => evaluateProgress({ objectives: [YIELD, { ...YIELD }] }, []), /duplicate/);
});

test('缺少 Entry 配置时使用论文默认目标（激活不再失败）', () => {
  for (const input of [undefined, null, {}, { maxRounds: 5 }]) {
    const cfg = resolveConfig(input);
    assert.ok(cfg.objectives.length >= 2);
    assert.equal(cfg.objectives[0].key, 'yield');
    assert.equal(cfg.objectives[0].direction, 'maximize');
    assert.equal(cfg.objectives[1].key, 'time');
    assert.equal(cfg.objectives[1].direction, 'minimize');
    assert.ok(Number.isInteger(cfg.maxRounds));
    assert.ok(cfg.regressionTolerance >= 0);
  }
  assert.equal(resolveConfig(undefined).maxRounds, DEFAULT_CONFIG.maxRounds);
  assert.equal(resolveConfig({ maxRounds: 5 }).maxRounds, 5);
});

test('createEvaluator 在没有配置时也可用，观测与重置都确定', () => {
  const service = createEvaluator();
  assert.equal(service.snapshot().surveys, undefined);
  assert.equal(service.snapshot().observations.length, 0);

  const advance = service.observe({ yield: 99, time: 61 }, 0);
  assert.equal(advance.action, 'advance');
  assert.equal(service.snapshot().observations.length, 1);

  service.reset();
  const cleared = service.snapshot();
  assert.equal(cleared.observations.length, 0);
  assert.ok(cleared.lastVerdict, 'reset 后应保留空状态判定');
  assert.equal(cleared.lastVerdict.reason, 'no-observations');
  assert.equal(cleared.lastVerdict.action, 'continue');
});

test('observe 拒绝非法数值且不改变已记录状态', () => {
  const service = createEvaluator(CONFIG);
  service.observe({ yield: 99 }, 0);
  const before = service.snapshot().observations.length;
  assert.throws(() => service.observe({ yield: 'not-a-number' }, 1), TypeError);
  assert.throws(() => service.observe(null, 1), TypeError);
  assert.throws(() => service.observe({}, 1), TypeError);
  assert.equal(service.snapshot().observations.length, before);
  assert.equal(service.snapshot().observations[0].values.yield, 99);
});

test('apply 注册服务与模型可见的最後判定上下文', () => {
  const provided = new Map();
  const contexts = [];
  const listeners = [];
  const ctx = {
    provide(key, value) {
      provided.set(key, value);
    },
    systemPrompt: {
      context(def) {
        contexts.push(def);
        return () => {};
      },
    },
    on(type, listener, options) {
      listeners.push({ type, listener, options });
      return () => {};
    },
  };

  const service = apply(ctx);

  assert.ok(provided.get(SERVICE_KEY), '应提供 named service');
  assert.equal(typeof provided.get(SERVICE_KEY).observe, 'function');

  const def = contexts.find((c) => c.name === CONTEXT_NAME);
  assert.ok(def, '应注册判定上下文');
  assert.equal(typeof def.text, 'function');
  assert.equal(typeof def.order, 'number');

  const emptyText = def.text();
  assert.ok(emptyText.startsWith(PREFIX));
  assert.equal(countOccurrences(emptyText, PREFIX), 1);
  assert.ok(emptyText.includes('no verdict yet'));

  service.observe({ yield: 99, time: 61 }, 0);
  const advanceText = def.text();
  assert.equal(countOccurrences(advanceText, PREFIX), 1);
  assert.ok(advanceText.includes('action=advance'));
  assert.ok(advanceText.includes('active=time'));

  // 推进优化第二个目标（time）导致 yield 从 100 掉到 99.5，超出允许容差。
  service.reset();
  service.observe({ yield: 100, time: 61 }, 0);
  service.observe({ yield: 99.5, time: 61 }, 1);
  const stopText = def.text();
  assert.ok(stopText.includes('action=stop'));
  assert.ok(stopText.includes('reason=regression'));
  assert.ok(stopText.includes('regressions=yield'));
  assert.equal(countOccurrences(stopText, PREFIX), 1);

  const hook = listeners.find((l) => l.type === 'session/event');
  assert.ok(hook, '应监听真实会话事件');
  assert.equal(hook.options && hook.options.global, true, '需要跨作用域观察真实会话事件');
});

test('无配置激活后事件推送改变判定', () => {
  const contexts = [];
  const listeners = [];
  const ctx = {
    provide() {},
    systemPrompt: { context: (def) => (contexts.push(def), () => {}) },
    on: (type, listener, options) => (listeners.push({ type, listener, options }), () => {}),
  };
  apply(ctx);
  const def = contexts[0];
  const listener = listeners[0].listener;

  assert.ok(def.text().includes('no verdict yet'));

  listener({}, { type: OBSERVATION_EVENT, data: { values: { yield: 99, time: 61 }, round: 0 } });
  assert.ok(def.text().includes('action=advance'));

  // 非本类型事件不改变判定
  listener({}, { type: 'user/message', data: { content: 'hi' } });
  assert.ok(def.text().includes('action=advance'));

  // 非法 payload 被忽略，不抛错也不改状态
  listener({}, { type: OBSERVATION_EVENT, data: { values: { yield: 'bad' } } });
  assert.ok(def.text().includes('action=advance'));
});

// ------------------------------------------------------- 真实宿主运行时检查

async function assembledText(ctx) {
  const assembled = await ctx.systemPrompt.assemble({});
  const parts = [];
  for (const c of assembled.contexts || []) parts.push(String(c.text));
  for (const s of assembled.sections || []) parts.push(String(s.text));
  return parts.join('\n');
}

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(service, '应能从真实宿主上下文解析到 autodnaFeedback 服务');
  for (const method of ['observe', 'evaluate', 'snapshot', 'reset']) {
    assert.equal(typeof service[method], 'function', `服务应暴露 ${method}()`);
  }

  const initial = service.snapshot();
  assert.ok(Array.isArray(initial.objectives), '配置应包含 objectives');
  assert.ok(initial.objectives.length >= 2, '默认配置应声明至少两个目标');
  for (const o of initial.objectives) {
    assert.equal(typeof o.key, 'string');
    assert.ok(Number.isFinite(o.target), `${o.key} 应有有限目标值`);
    assert.ok(o.direction === 'maximize' || o.direction === 'minimize');
  }
  assert.ok(Number.isInteger(initial.maxRounds) && initial.maxRounds >= 1);
  assert.ok(Number.isFinite(initial.regressionTolerance) && initial.regressionTolerance >= 0);
  const config = {
    objectives: initial.objectives,
    maxRounds: initial.maxRounds,
    regressionTolerance: initial.regressionTolerance,
  };
  const [first, second] = config.objectives;
  const allowed = toleranceOf(first) + config.regressionTolerance;

  service.reset();
  assert.equal(service.snapshot().observations.length, 0);
  const emptyVerdict = service.snapshot().lastVerdict;
  assert.ok(emptyVerdict, 'reset 后应给出空状态判定');
  assert.equal(emptyVerdict.reason, 'no-observations');

  const emptyText = await assembledText(ctx);
  assert.equal(countOccurrences(emptyText, PREFIX), 1, '上下文前缀只出现一次');
  assert.ok(emptyText.includes('no verdict yet'));

  // 真实会话事件通道：通过 ctx.sessions 创建会话并追加事件，而不是伪造 ctx.emit。
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const emit = (values, round) => {
    session.append(OBSERVATION_EVENT, { values, round });
  };

  service.reset();
  emit({ [first.key]: unmetValue(first, 1) }, 0);
  let snap = service.snapshot();
  assert.equal(snap.observations.length, 1, '真实会话事件应被记录');
  assert.equal(snap.observations[0].values[first.key], unmetValue(first, 1));
  assert.equal(snap.lastVerdict.action, 'continue');
  assert.equal(snap.lastVerdict.reason, 'below-target');
  assert.ok(isClose(snap.lastVerdict.gap, 1), '应报告 1 的目标差距');

  service.reset();
  emit({ [first.key]: metValue(first, 1), [second.key]: unmetValue(second, 1) }, 0);
  snap = service.snapshot();
  assert.equal(snap.lastVerdict.action, 'advance');
  assert.equal(snap.lastVerdict.activeObjective, second.key);
  assert.deepEqual(snap.lastVerdict.metObjectives, [first.key]);
  const advanceText = await assembledText(ctx);
  assert.equal(countOccurrences(advanceText, PREFIX), 1);
  assert.ok(advanceText.includes('action=advance'));
  assert.ok(advanceText.includes(`active=${second.key}`));

  service.reset();
  const base = metValue(first, allowed + 2);
  emit({ [first.key]: base, [second.key]: unmetValue(second, 1) }, 0);
  emit({ [first.key]: degrade(first, base, allowed + 0.5), [second.key]: unmetValue(second, 1) }, 1);
  snap = service.snapshot();
  assert.equal(snap.lastVerdict.action, 'stop');
  assert.equal(snap.lastVerdict.reason, 'regression');
  assert.equal(snap.lastVerdict.regressions[0].key, first.key);
  assert.ok(snap.lastVerdict.regressions[0].drop > allowed);
  const stopText = await assembledText(ctx);
  assert.ok(stopText.includes('action=stop'));
  assert.ok(stopText.includes('reason=regression'));
  assert.ok(stopText.includes(`regressions=${first.key}`));

  service.reset();
  const tolerantBase = metValue(first, allowed + 2);
  emit({ [first.key]: tolerantBase, [second.key]: unmetValue(second, 1) }, 0);
  emit({ [first.key]: degrade(first, tolerantBase, allowed), [second.key]: unmetValue(second, 1) }, 1);
  snap = service.snapshot();
  assert.notEqual(snap.lastVerdict.reason, 'regression', '容差内的波动不应触发停止');
  assert.deepEqual(snap.lastVerdict.regressions, []);

  service.reset();
  emit({ [first.key]: metValue(first, 1), [second.key]: metValue(second, 1) }, 0);
  snap = service.snapshot();
  assert.equal(snap.lastVerdict.action, 'stop');
  assert.equal(snap.lastVerdict.reason, 'all-targets-met');
  assert.equal(snap.lastVerdict.activeObjective, null);

  service.reset();
  emit({ [first.key]: unmetValue(first, 1) }, config.maxRounds);
  snap = service.snapshot();
  assert.equal(snap.lastVerdict.action, 'stop');
  assert.equal(snap.lastVerdict.reason, 'max-rounds');

  service.reset();
  emit({ [first.key]: 'not-a-number' }, 0);
  assert.equal(service.snapshot().observations.length, 0, '非法事件不应污染状态');

  service.reset();
  service.observe({ [first.key]: unmetValue(first, 1) }, 0);
  const countBefore = service.snapshot().observations.length;
  assert.throws(() => service.observe({ [first.key]: 'not-a-number' }, 1), TypeError);
  assert.equal(service.snapshot().observations.length, countBefore);

  service.reset();
  assert.equal(service.snapshot().lastVerdict.reason, 'no-observations');
}