// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  correctFilter,
  multisetPRF,
  lcsLength,
  lcsPRF,
  cohenKappa,
  spearman,
  kendallTau,
  createStrategyEval,
} from './index.mjs';

const SERVICE_NAME = 'asdStrategyEval';
const SELECTED = 'Instruction';
const SEG = {
  r1: { text: '感谢您的配合。', strategy: 'Reinforcement' },
  i1: { text: '请告诉我疼痛评分。', strategy: 'Instruction' },
  r2: { text: '我们会继续观察。', strategy: 'Reinforcement' },
  i2: { text: '请深呼吸。', strategy: 'Instruction' },
};
const mixed = () => [{ ...SEG.r1 }, { ...SEG.i1 }, { ...SEG.r2 }];
const allMatch = () => [{ ...SEG.i1 }, { ...SEG.i2 }];

// ---------- 纯逻辑：Correct ----------
test('correctFilter keeps only segments using the selected strategy', () => {
  const result = correctFilter(mixed(), SELECTED);
  assert.equal(result.text, SEG.i1.text);
  assert.deepEqual(result.kept.map((seg) => seg.text), [SEG.i1.text]);
  assert.deepEqual(result.removed.map((seg) => seg.text), [SEG.r1.text, SEG.r2.text]);
  assert.equal(result.corrected, true);
  assert.equal(result.removedCount, 2);
});

test('correctFilter reports no correction when every segment matches', () => {
  const result = correctFilter(allMatch(), SELECTED);
  assert.equal(result.text, SEG.i1.text + SEG.i2.text);
  assert.equal(result.removed.length, 0);
  assert.equal(result.corrected, false);
  assert.equal(result.removedCount, 0);
});

test('correctFilter handles the empty input and rejects malformed input', () => {
  const empty = correctFilter([], SELECTED);
  assert.equal(empty.text, '');
  assert.equal(empty.corrected, false);
  assert.throws(() => correctFilter('not-an-array', SELECTED), TypeError);
  assert.throws(() => correctFilter([], ''), TypeError);
  assert.throws(() => correctFilter([{ text: 'x' }], SELECTED), TypeError);
  assert.throws(() => correctFilter([{ text: 1, strategy: SELECTED }], SELECTED), TypeError);
});

// ---------- 纯逻辑：Multiset PRF ----------
test('multisetPRF is order-insensitive and counts multiplicity', () => {
  const reordered = multisetPRF(
    ['Reinforcement', 'Instruction', 'Question'],
    ['Instruction', 'Reinforcement', 'Question'],
  );
  assert.deepEqual(reordered, { overlap: 3, precision: 1, recall: 1, f1: 1 });

  const partial = multisetPRF(['Instruction'], ['Instruction', 'Instruction', 'Reinforcement']);
  assert.equal(partial.overlap, 1);
  assert.equal(partial.precision, 1);
  assert.ok(Math.abs(partial.recall - 1 / 3) < 1e-12);
  assert.ok(Math.abs(partial.f1 - 1 / 2) < 1e-12);
});

test('multisetPRF handles empty inputs and rejects bad input', () => {
  assert.deepEqual(multisetPRF([], ['Instruction']), { overlap: 0, precision: 0, recall: 0, f1: 0 });
  assert.deepEqual(multisetPRF([], []), { overlap: 0, precision: 0, recall: 0, f1: 0 });
  assert.throws(() => multisetPRF('bad', []), TypeError);
  assert.throws(() => multisetPRF([], [1]), TypeError);
});

// ---------- 纯逻辑：LCS PRF ----------
test('lcsLength is order sensitive', () => {
  assert.equal(lcsLength(['a', 'b', 'c'], ['a', 'c']), 2);
  assert.equal(lcsLength([], ['a']), 0);
  assert.equal(lcsLength(['a'], ['b']), 0);
});

test('lcsPRF uses the LCS match over both lengths', () => {
  const reordered = lcsPRF(
    ['Reinforcement', 'Instruction', 'Question'],
    ['Instruction', 'Reinforcement', 'Question'],
  );
  assert.equal(reordered.match, 2);
  assert.ok(Math.abs(reordered.precision - 2 / 3) < 1e-12);
  assert.ok(Math.abs(reordered.recall - 2 / 3) < 1e-12);
  assert.ok(Math.abs(reordered.f1 - 2 / 3) < 1e-12);

  assert.deepEqual(lcsPRF([], []), { match: 0, precision: 0, recall: 0, f1: 0 });
  assert.throws(() => lcsPRF('x', []), TypeError);
});

// ---------- 纯逻辑：评委一致性 ----------
test('cohenKappa covers perfect, reversed and partial agreement', () => {
  const perfect = cohenKappa([1, 2, 3, 4], [1, 2, 3, 4]);
  assert.equal(perfect.po, 1);
  assert.equal(perfect.pe, 0.25);
  assert.equal(perfect.kappa, 1);

  const reversed = cohenKappa([1, 2, 3, 4], [4, 3, 2, 1]);
  assert.equal(reversed.po, 0);
  assert.ok(Math.abs(reversed.kappa + 1 / 3) < 1e-12);

  const partial = cohenKappa([1, 2, 3, 4], [1, 2, 4, 3]);
  assert.equal(partial.po, 0.5);
  assert.ok(Math.abs(partial.kappa - 1 / 3) < 1e-12);

  const ties = cohenKappa([1, 1, 2, 2], [1, 1, 2, 2]);
  assert.equal(ties.kappa, 1);
  assert.equal(ties.pe, 0.5);
});

test('spearman uses average ranks and matches known values', () => {
  assert.ok(Math.abs(spearman([1, 2, 3, 4], [1, 2, 3, 4]) - 1) < 1e-12);
  assert.ok(Math.abs(spearman([1, 2, 3, 4], [4, 3, 2, 1]) + 1) < 1e-12);
  assert.ok(Math.abs(spearman([1, 2, 3, 4], [1, 2, 4, 3]) - 0.8) < 1e-12);
  assert.equal(spearman([1, 1, 2, 2], [1, 1, 2, 2]), 1);
  assert.equal(spearman([5, 5, 5], [1, 2, 3]), 0);
});

test('kendallTau is tau-a and matches known values', () => {
  assert.equal(kendallTau([1, 2, 3, 4], [1, 2, 3, 4]), 1);
  assert.equal(kendallTau([1, 2, 3, 4], [4, 3, 2, 1]), -1);
  assert.ok(Math.abs(kendallTau([1, 2, 3, 4], [1, 2, 4, 3]) - 2 / 3) < 1e-12);
  assert.ok(Math.abs(kendallTau([1, 1, 2, 2], [1, 1, 2, 2]) - 2 / 3) < 1e-12);
});

test('judge helpers reject malformed samples', () => {
  assert.throws(() => cohenKappa([1], [1, 2]), TypeError);
  assert.throws(() => cohenKappa([], []), TypeError);
  assert.throws(() => spearman([1], [1]), TypeError);
  assert.throws(() => kendallTau([1], [1]), TypeError);
});

// ---------- 服务状态 ----------
test('service records correction and judge/strategy feedback', () => {
  const evaluator = createStrategyEval();
  const service = evaluator.service;
  assert.deepEqual(service.stats(), {
    turns: 0,
    correctedTurns: 0,
    correctionRate: 0,
    lastCorrection: null,
    lastStrategyEval: null,
    judgeMeta: null,
  });

  service.correct(mixed(), SELECTED);
  service.correct(allMatch(), SELECTED);
  const stats = service.stats();
  assert.equal(stats.turns, 2);
  assert.equal(stats.correctedTurns, 1);
  assert.equal(stats.correctionRate, 0.5);
  assert.deepEqual(stats.lastCorrection, { selected: SELECTED, corrected: false, removedCount: 0 });

  service.evaluateStrategies(
    ['Reinforcement', 'Instruction', 'Question'],
    ['Instruction', 'Reinforcement', 'Question'],
  );
  assert.equal(service.stats().lastStrategyEval.multi.overlap, 3);
  assert.equal(service.stats().lastStrategyEval.lcs.match, 2);

  service.evaluateJudges([1, 2, 3, 4], [1, 2, 3, 4]);
  assert.deepEqual(service.stats().judgeMeta, { kappa: 1, rho: 1, tau: 1 });

  assert.throws(() => service.correct('bad', SELECTED), TypeError);
  assert.throws(() => service.evaluateStrategies('bad', []), TypeError);
  assert.throws(() => service.evaluateJudges([1], [1, 2]), TypeError);
  assert.equal(service.stats().turns, 2, 'rejected calls must not change the statistics');
});

// ---------- 真实接口：插件装配与事件记录 ----------
function createFakeCtx() {
  const provided = new Map();
  const listeners = [];
  const registry = new Map();
  const tools = {
    register(tool) {
      registry.set(tool.name, tool);
      return () => registry.delete(tool.name);
    },
    get(toolName) {
      return registry.get(toolName);
    },
    schemas() {
      return [...registry.values()].map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
    },
    names() {
      return [...registry.keys()];
    },
  };
  return {
    provided,
    tools,
    provide(serviceName, value) {
      provided.set(serviceName, value);
    },
    on(eventName, listener) {
      if (eventName === 'session/event') listeners.push(listener);
    },
    effect() {
      return () => {};
    },
    emitEvent(session, event) {
      for (const listener of listeners) listener(session, event);
    },
    listeners,
  };
}

function toolResult(session, ctx, callId, content, isError) {
  ctx.emitEvent(session, {
    type: 'tool/result',
    data: { message: { toolCallId: callId, content: [{ type: 'text', text: JSON.stringify(content) }], ...(isError ? { isError: true } : {}) } },
  });
}

test('apply registers the declared service and three model-visible tools', () => {
  const ctx = createFakeCtx();
  const evaluator = apply(ctx);
  assert.ok(evaluator && evaluator.service);
  assert.equal(name, 'asd-strategy-eval-feedback');
  assert.deepEqual(inject, ['tools']);
  const service = ctx.provided.get(SERVICE_NAME);
  assert.equal(typeof service.correct, 'function');
  assert.equal(typeof service.evaluateStrategies, 'function');
  assert.equal(typeof service.evaluateJudges, 'function');
  assert.equal(typeof service.stats, 'function');

  assert.deepEqual(ctx.tools.names().sort(), ['judge_agreement', 'strategy_agreement', 'strategy_correct']);
  const correctTool = ctx.tools.get('strategy_correct');
  assert.deepEqual(correctTool.parameters.required, ['segments', 'selected']);
  assert.ok(correctTool.parameters.properties.segments && correctTool.parameters.properties.selected);
  assert.equal(typeof correctTool.execute, 'function');
  assert.ok(correctTool.description.length > 0);

  const strategyTool = ctx.tools.get('strategy_agreement');
  assert.deepEqual(strategyTool.parameters.required, ['pred', 'ref']);
  const judgeTool = ctx.tools.get('judge_agreement');
  assert.deepEqual(judgeTool.parameters.required, ['judgeScores', 'humanScores']);

  assert.throws(() => apply({}), TypeError);
});

test('tools compute deterministically and reject malformed arguments', async () => {
  const ctx = createFakeCtx();
  apply(ctx);
  const correctTool = ctx.tools.get('strategy_correct');
  const strategyTool = ctx.tools.get('strategy_agreement');
  const judgeTool = ctx.tools.get('judge_agreement');

  const corrected = await correctTool.execute({ segments: mixed(), selected: SELECTED });
  assert.equal(corrected.text, SEG.i1.text);
  assert.equal(corrected.corrected, true);

  const strategy = await strategyTool.execute({
    pred: ['Reinforcement', 'Instruction', 'Question'],
    ref: ['Instruction', 'Reinforcement', 'Question'],
  });
  assert.equal(strategy.multi.overlap, 3);
  assert.equal(strategy.lcs.match, 2);

  const judge = await judgeTool.execute({ judgeScores: [1, 2, 3, 4], humanScores: [1, 2, 4, 3] });
  assert.ok(Math.abs(judge.kappa - 1 / 3) < 1e-12);
  assert.ok(Math.abs(judge.rho - 0.8) < 1e-12);
  assert.ok(Math.abs(judge.tau - 2 / 3) < 1e-12);

  await assert.rejects(() => correctTool.execute({ segments: 'bad', selected: SELECTED }), TypeError);
  await assert.rejects(() => strategyTool.execute({ pred: 'bad', ref: [] }), TypeError);
  await assert.rejects(() => judgeTool.execute({ judgeScores: [1], humanScores: [1, 2] }), TypeError);

  // 工具本身只做纯计算，状态由真实事件记录（避免双重计数）。
  assert.equal(ctx.provided.get(SERVICE_NAME).stats().turns, 0);
});

test('real tool events are recorded exactly once and drive session summaries', () => {
  const ctx = createFakeCtx();
  apply(ctx);
  const service = ctx.provided.get(SERVICE_NAME);
  const session = { id: 'session-fixture' };

  ctx.emitEvent(session, { type: 'tool/call', data: { callId: 'c1', name: 'strategy_correct', arguments: JSON.stringify({ segments: mixed(), selected: SELECTED }) } });
  toolResult(session, ctx, 'c1', { text: SEG.i1.text, kept: [{ text: SEG.i1.text }], removed: [{ text: SEG.r1.text }, { text: SEG.r2.text }], corrected: true, removedCount: 2 });
  // 重复投递同一个结果事件不能再次计数。
  toolResult(session, ctx, 'c1', { text: SEG.i1.text, kept: [{ text: SEG.i1.text }], removed: [{ text: SEG.r1.text }, { text: SEG.r2.text }], corrected: true, removedCount: 2 });
  assert.equal(service.stats().turns, 1);
  assert.equal(service.stats().correctedTurns, 1);
  assert.deepEqual(service.stats().lastCorrection, { selected: SELECTED, corrected: true, removedCount: 2 });

  // 失败的工具结果不计入反馈。
  ctx.emitEvent(session, { type: 'tool/call', data: { callId: 'c2', name: 'strategy_correct', arguments: JSON.stringify({ segments: mixed(), selected: SELECTED }) } });
  toolResult(session, ctx, 'c2', { error: 'bad input' }, true);
  assert.equal(service.stats().turns, 1);

  // 第二次成功的 Correct 执行覆盖 lastCorrection。
  ctx.emitEvent(session, { type: 'tool/call', data: { callId: 'c3', name: 'strategy_correct', arguments: JSON.stringify({ segments: allMatch(), selected: SELECTED }) } });
  toolResult(session, ctx, 'c3', { text: SEG.i1.text + SEG.i2.text, kept: [{ text: SEG.i1.text }, { text: SEG.i2.text }], removed: [], corrected: false, removedCount: 0 });
  assert.equal(service.stats().turns, 2);
  assert.equal(service.stats().correctedTurns, 1);
  assert.deepEqual(service.stats().lastCorrection, { selected: SELECTED, corrected: false, removedCount: 0 });

  // 策略与评委工具事件记录到 last* 字段。
  ctx.emitEvent(session, { type: 'tool/call', data: { callId: 'c4', name: 'strategy_agreement', arguments: JSON.stringify({ pred: ['Instruction'], ref: ['Instruction'] }) } });
  toolResult(session, ctx, 'c4', { multi: { overlap: 1, precision: 1, recall: 1, f1: 1 }, lcs: { match: 1, precision: 1, recall: 1, f1: 1 } });
  assert.equal(service.stats().lastStrategyEval.lcs.match, 1);

  ctx.emitEvent(session, { type: 'tool/call', data: { callId: 'c5', name: 'judge_agreement', arguments: JSON.stringify({ judgeScores: [1, 1, 2, 2], humanScores: [1, 1, 2, 2] }) } });
  toolResult(session, ctx, 'c5', { kappa: 1, rho: 1, tau: 2 / 3 });
  assert.deepEqual(service.stats().judgeMeta, { kappa: 1, rho: 1, tau: 2 / 3 });

  const summary = service.sessionSummary(session);
  assert.equal(summary.toolCalls, 4);
  assert.equal(summary.corrections, 2);
  assert.equal(summary.corrected, 1);
  assert.equal(summary.strategies, 1);
  assert.equal(summary.judges, 1);
  assert.equal(summary.closed, false);

  ctx.emitEvent(session, { type: 'turn/end', data: { turn: 0, step: 0 } });
  assert.equal(service.sessionSummary(session).closed, true);
  assert.equal(service.completedSessions().length, 1);
  assert.equal(service.completedSessions()[0].turns, 1);
});

// ---------- 真实 Profile 自检（DSH 探针调用 runtimeCheck(ctx, assert)） ----------
function discoverTool(ctx, fields, preferredName) {
  const schemas = typeof ctx.tools.schemas === 'function' ? ctx.tools.schemas() : [];
  const candidate = schemas.find((schema) => schema
    && schema.name === preferredName
    && schema.parameters
    && schema.parameters.properties
    && fields.every((field) => Object.prototype.hasOwnProperty.call(schema.parameters.properties, field)));
  return candidate || null;
}

async function callTool(ctx, toolName, args) {
  const call = {
    type: 'tool-call',
    id: 'selftest-' + toolName + '-' + Math.random().toString(36).slice(2, 10),
    name: toolName,
    arguments: JSON.stringify(args),
  };
  const batch = await ctx.tools.execute({ calls: [call], signal: new AbortController().signal });
  return batch.results[0].result;
}

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context');
  const service = ctx.reflect.get(SERVICE_NAME) || ctx[SERVICE_NAME];
  assert.ok(service && typeof service === 'object', 'the Entry must provide ' + SERVICE_NAME);
  for (const method of ['correct', 'evaluateStrategies', 'evaluateJudges', 'stats']) {
    assert.equal(typeof service[method], 'function', SERVICE_NAME + '.' + method + ' must be callable');
  }

  // 1) Correct 机制与统计（直接调用服务）。
  const before = service.stats();
  const mixedResult = service.correct(mixed(), SELECTED);
  assert.equal(mixedResult.text, SEG.i1.text);
  assert.deepEqual(mixedResult.kept.map((seg) => seg.text), [SEG.i1.text]);
  assert.deepEqual(mixedResult.removed.map((seg) => seg.text), [SEG.r1.text, SEG.r2.text]);
  const allResult = service.correct(allMatch(), SELECTED);
  assert.equal(allResult.corrected, false);
  const after = service.stats();
  assert.equal(after.turns - before.turns, 2);
  assert.equal(after.correctedTurns - before.correctedTurns, 1);
  assert.equal(after.correctionRate, after.correctedTurns / after.turns);

  // 2) 策略与评委机制。
  const strategy = service.evaluateStrategies(
    ['Reinforcement', 'Instruction', 'Question'],
    ['Instruction', 'Reinforcement', 'Question'],
  );
  assert.equal(strategy.multi.overlap, 3);
  assert.equal(strategy.multi.f1, 1);
  assert.equal(strategy.lcs.match, 2);
  const judge = service.evaluateJudges([1, 2, 3, 4], [1, 2, 3, 4]);
  assert.deepEqual(judge, { kappa: 1, rho: 1, tau: 1 });

  // 3) 拒绝路径。
  assert.throws(() => service.correct('bad', SELECTED), TypeError);
  assert.throws(() => service.evaluateStrategies('bad', []), TypeError);
  assert.throws(() => service.evaluateJudges([1], [1, 2]), TypeError);

  // 4) 模型可见工具确实可执行。
  const correctTool = discoverTool(ctx, ['segments', 'selected'], 'strategy_correct');
  const strategyTool = discoverTool(ctx, ['pred', 'ref'], 'strategy_agreement');
  const judgeTool = discoverTool(ctx, ['judgeScores', 'humanScores'], 'judge_agreement')
    || discoverTool(ctx, ['judge', 'human'], 'judge_agreement');
  assert.ok(correctTool, 'a model-visible tool must declare segments + selected');
  assert.ok(strategyTool, 'a model-visible tool must declare pred + ref');
  assert.ok(judgeTool, 'a model-visible tool must declare judgeScores + humanScores');
  for (const [tool, fields] of [
    [correctTool, ['segments', 'selected']],
    [strategyTool, ['pred', 'ref']],
    [judgeTool, ['judgeScores', 'humanScores']],
  ]) {
    const definition = ctx.tools.get(tool.name);
    assert.ok(definition, 'ctx.tools.get(' + tool.name + ') must resolve the registered tool');
    assert.equal(typeof definition.execute, 'function');
    assert.ok(typeof definition.description === 'string' && definition.description.length > 0);
    for (const field of fields) {
      assert.ok(tool.parameters.required.includes(field), tool.name + ' must require ' + field);
    }
  }

  const toolCorrect = await callTool(ctx, correctTool.name, { segments: mixed(), selected: SELECTED });
  assert.notEqual(toolCorrect.isError, true, 'valid Correct tool input must not fail');
  const toolCorrectValue = typeof toolCorrect.value === 'string' ? JSON.parse(toolCorrect.value) : toolCorrect.value;
  assert.equal(toolCorrectValue.text, SEG.i1.text);
  assert.equal(toolCorrectValue.corrected, true);

  const judgeArgs = Object.prototype.hasOwnProperty.call(
    judgeTool.parameters.properties,
    'judgeScores',
  )
    ? { judgeScores: [1, 2, 3, 4], humanScores: [1, 2, 4, 3] }
    : { judge: [1, 2, 3, 4], human: [1, 2, 4, 3] };
  const toolJudge = await callTool(ctx, judgeTool.name, judgeArgs);
  assert.notEqual(toolJudge.isError, true);
  const toolJudgeValue = typeof toolJudge.value === 'string' ? JSON.parse(toolJudge.value) : toolJudge.value;
  assert.ok(Math.abs(toolJudgeValue.kappa - 1 / 3) < 1e-12);

  const badCorrect = await callTool(ctx, correctTool.name, { segments: 'bad', selected: SELECTED });
  assert.equal(badCorrect.isError, true, 'malformed Correct input must be a tool error');

  // 5) 直接工具调用不产生会话事件，因此不改变反馈统计（记录来自真实 tool/result）。
  assert.equal(service.stats().turns, after.turns, 'tool dispatch without a session must not add feedback turns');
}