// LOCKED: false
// LOCKED: false
/**
 * Tests for the chatdrug evaluation-feedback plugin.
 *
 * Two layers:
 *  - deterministic unit tests over the pure feature/judge/aggregation helpers and
 *    the service assembled by `apply()` with an in-process fake DSH context;
 *  - `runtimeCheck`, executed by the host inside a real DSH Profile, which
 *    verifies the service contract and the real `session/event` auto-evaluation
 *    path (no fabricated step/end fields, no faked ctx methods).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  apply,
  candidateFromText,
  classifyFailures,
  hitRatio,
  makeMoleculeJudge,
  makeSequenceJudge,
  moleculeFeatures,
  name,
  inject,
  parseSmiles,
  sequenceFeatures,
} from './index.mjs';

const SERVICE_NAME = 'chatdrugEvalService';

function approx(actual, expected, eps = 1e-12) {
  return typeof actual === 'number' && Math.abs(actual - expected) <= eps;
}

function fakeCtx() {
  const services = new Map();
  const listeners = new Map();
  const ctx = {
    provide(key, value) {
      services.set(key, value);
    },
    on(key, fn) {
      const list = listeners.get(key) || [];
      list.push(fn);
      listeners.set(key, list);
      return () => {
        const current = listeners.get(key) || [];
        listeners.set(key, current.filter((item) => item !== fn));
      };
    },
    reflect: {
      get(key) {
        return services.get(key);
      },
    },
  };
  return {
    ctx,
    services,
    emitSessionEvent(event) {
      for (const fn of listeners.get('session/event') || []) fn({ id: 'fake-session' }, event);
    },
  };
}

function assistantEvent(text, turn = 1, step = 1) {
  return {
    type: 'assistant/message',
    data: {
      turn,
      step,
      message: {
        id: 'msg-' + turn + '-' + step,
        role: 'assistant',
        content: typeof text === 'string' ? [{ type: 'text', text }] : text,
        source: { kind: 'model', provider: 'selftest', model: 'deterministic' },
      },
      stream: [],
    },
  };
}

test('plugin declares its service prefix and stays an extension (inject = [])', () => {
  assert.equal(name, 'chatdrug-eval-feedback');
  assert.ok(Array.isArray(inject));
  assert.deepEqual(inject, [], '插件只观察会话事件，不替换原生 Agent 循环');
});

// ---------- molecule features ----------

test('moleculeFeatures counts heavy atoms, rings and HBD deterministically', () => {
  const ethanol = moleculeFeatures('CCO');
  assert.equal(ethanol.heavyAtoms, 3);
  assert.equal(ethanol.ringCount, 0);
  assert.equal(ethanol.hbd, 1);
  assert.equal(ethanol.hba, 1);
  assert.ok(approx(ethanol.polarFraction, 1 / 3));

  const glycol = moleculeFeatures('OCCO');
  assert.equal(glycol.hbd, 2, '乙二醇有两个羟基氢');
  assert.equal(glycol.heavyAtoms, 4);

  const phenol = moleculeFeatures('c1ccccc1O');
  assert.equal(phenol.heavyAtoms, 7, '芳环必须按小写芳香原子计数');
  assert.equal(phenol.ringCount, 1);
  assert.equal(phenol.hbd, 1);
  assert.equal(phenol.hba, 1);

  const decalin = moleculeFeatures('C1CCC2CCCCC2C1');
  assert.equal(decalin.ringCount, 2, '两个环闭合键 => 两个环');
  assert.equal(decalin.heavyAtoms, 10);

  const halide = moleculeFeatures('CC(F)Cl');
  assert.equal(halide.heavyAtoms, 4);
  assert.equal(halide.halogenCount, 2);
  assert.ok(approx(halide.halogenFraction, 0.5));
});

test('moleculeFeatures rejects empty input, unclosed rings and unbalanced branches', () => {
  assert.throws(() => moleculeFeatures(''), TypeError);
  assert.throws(() => moleculeFeatures('   '), TypeError);
  assert.throws(() => moleculeFeatures('C1CC'), SyntaxError, '未闭合环必须被拒绝');
  assert.throws(() => moleculeFeatures('C1CCCCC1C2'), SyntaxError);
  assert.throws(() => moleculeFeatures('C(C'), SyntaxError, '未闭合分支必须被拒绝');
  assert.throws(() => moleculeFeatures('C)'), SyntaxError);
  assert.throws(() => moleculeFeatures('C1CCCCC1Q'), SyntaxError, '未知元素必须被拒绝');
  assert.throws(() => parseSmiles('[C'), SyntaxError);
  assert.doesNotThrow(() => moleculeFeatures('C1CCCCC1'));
});

// ---------- sequence features ----------

test('sequenceFeatures computes composition fractions for the documented example', () => {
  const features = sequenceFeatures('AAASHFFNL');
  assert.equal(features.length, 9);
  assert.ok(approx(features.hydrophobicFraction, 6 / 9), 'A,A,A,F,F,L 为疏水残基');
  assert.ok(approx(features.chargedFraction, 1 / 9), 'H 为带电残基');
  assert.ok(approx(features.helixFraction, 5 / 9), 'A,A,A,H,L 为螺旋倾向残基');
  assert.ok(approx(features.strandFraction, 2 / 9), 'F,F 为折叠倾向残基');

  const lower = sequenceFeatures('aaashffnl');
  assert.equal(lower.length, 9, '小写序列按大写残基统计');
  assert.ok(approx(lower.helixFraction, 5 / 9));
});

test('sequenceFeatures rejects non-standard residues and empty input', () => {
  assert.throws(() => sequenceFeatures('AAAX'), SyntaxError);
  assert.throws(() => sequenceFeatures('AAAB'), SyntaxError);
  assert.throws(() => sequenceFeatures(''), TypeError);
  assert.doesNotThrow(() => sequenceFeatures('ACDEFGHIKLMNPQRSTVWY'));
});

// ---------- judges: D/E split ----------

test('molecule judge separates D (threshold) from E (strictThreshold)', () => {
  const judge = makeMoleculeJudge({ property: 'hbd', direction: 'increase', threshold: 0, strictThreshold: 1 });

  const below = judge({ input: 'CC', output: 'CCO' });
  assert.equal(below.valid, true);
  assert.equal(below.success, false, 'Δ=1 未超过 E 阈值 1');
  assert.equal(below.feedback, true, 'Δ=1 超过 D 阈值 0');
  assert.equal(below.reason, 'below-threshold');
  assert.equal(below.metrics.delta, 1);
  assert.equal(below.metrics.input, 0);
  assert.equal(below.metrics.output, 1);
  assert.equal(below.metrics.threshold, 0);
  assert.equal(below.metrics.strictThreshold, 1);

  const flat = judge({ input: 'CC', output: 'CC' });
  assert.equal(flat.reason, 'no-change');
  assert.equal(flat.feedback, false);

  const hit = judge({ input: 'CC', output: 'OCCO' });
  assert.equal(hit.success, true);
  assert.equal(hit.reason, 'hit');

  const invalid = judge({ input: 'CC', output: 'C1CC' });
  assert.equal(invalid.valid, false);
  assert.equal(invalid.reason, 'invalid-smiles');
});

test('judge defaults strictThreshold to threshold and supports decrease direction', () => {
  const loose = makeMoleculeJudge({ property: 'hbd', direction: 'increase', threshold: 0 });
  const looseHit = loose({ input: 'CC', output: 'CCO' });
  assert.equal(looseHit.success, true);
  assert.equal(looseHit.metrics.strictThreshold, 0);

  const shrink = makeMoleculeJudge({ property: 'heavyAtoms', direction: 'decrease', threshold: 0 });
  const smaller = shrink({ input: 'CCC', output: 'CC' });
  assert.equal(smaller.valid, true);
  assert.equal(smaller.metrics.delta, -1);
  assert.equal(smaller.success, true, 'decrease 方向下重原子减少即为改善');

  assert.throws(() => makeMoleculeJudge({ property: 'nope', direction: 'increase', threshold: 0 }), TypeError);
  assert.throws(() => makeMoleculeJudge({ property: 'hbd', direction: 'sideways', threshold: 0 }), TypeError);
});

test('sequence judge judges helix fraction and length', () => {
  const helixJudge = makeSequenceJudge({ property: 'helixFraction', direction: 'increase', threshold: 0 });
  const helix = helixJudge({ input: 'VVVVVVVVV', output: 'AAAAAAAAA' });
  assert.equal(helix.valid, true);
  assert.equal(helix.metrics.delta, 1);
  assert.equal(helix.success, true);
  assert.equal(helix.feedback, true);

  const bad = helixJudge({ input: 'VVVVVVVVV', output: 'AAAX' });
  assert.equal(bad.valid, false);
  assert.equal(bad.reason, 'invalid-sequence');

  const lengthJudge = makeSequenceJudge({ property: 'length', direction: 'increase', threshold: 0 });
  const longer = lengthJudge({ input: 'VVVVVVVVV', output: 'AAAAAAAAAA' });
  assert.equal(longer.metrics.input, 9);
  assert.equal(longer.metrics.output, 10);
  assert.equal(longer.success, true);
});

// ---------- aggregation ----------

test('hitRatio uses only valid edits and is null when nothing is valid', () => {
  const hit = { valid: true, success: true, reason: 'hit' };
  const below = { valid: true, success: false, reason: 'below-threshold' };
  const invalid = { valid: false, success: false, reason: 'invalid-smiles' };

  assert.equal(hitRatio([]), null, '没有记录时命中率为 null，不虚构 0');
  assert.equal(hitRatio([invalid, invalid]), null);
  assert.equal(hitRatio([hit, below, invalid]), 1 / 2);
  assert.equal(hitRatio([hit, hit]), 1);
});

test('classifyFailures buckets every invalid reason into failures.invalid', () => {
  const failures = classifyFailures([
    { valid: false, success: false, reason: 'invalid-smiles' },
    { valid: false, success: false, reason: 'invalid-sequence' },
    { valid: false, success: false, reason: 'invalid-unknown-task' },
    { valid: true, success: true, reason: 'hit' },
    { valid: true, success: false, reason: 'no-change' },
    { valid: true, success: false, reason: 'below-threshold' },
    { valid: true, success: false, reason: 'unexpected-bucket' },
  ]);
  assert.equal(failures.invalid, 3, 'invalid 不能落入 other');
  assert.equal(failures.hit, 1);
  assert.equal(failures['no-change'], 1);
  assert.equal(failures['below-threshold'], 1);
  assert.equal(failures.other, 1);
});

test('candidateFromText extracts the last non-empty line and strips wrappers', () => {
  assert.equal(candidateFromText('first line\n\n  CCO  \n'), 'CCO');
  assert.equal(candidateFromText('- `CCO`'), 'CCO');
  assert.equal(candidateFromText('2. CCO.'), 'CCO');
  assert.equal(candidateFromText('   \n  '), '');
  assert.equal(candidateFromText(undefined), '');
});

// ---------- service behaviour ----------

test('apply provides the service and evaluate keeps x_in/x_out and metrics', () => {
  const { ctx, services } = fakeCtx();
  const svc = apply(ctx);
  assert.equal(services.get(SERVICE_NAME), svc, '服务必须由 ctx.provide 暴露');
  assert.equal(ctx.reflect.get(SERVICE_NAME), svc);

  svc.registerTask({
    taskId: 'mol-hbd',
    kind: 'molecule',
    input: 'CC',
    property: 'hbd',
    direction: 'increase',
    threshold: 0,
    strictThreshold: 1,
  });
  const record = svc.evaluate({ taskId: 'mol-hbd', output: 'CCO' });
  assert.equal(record.taskId, 'mol-hbd');
  assert.equal(record.valid, true);
  assert.equal(record.success, false);
  assert.equal(record.feedback, true);
  assert.equal(record.reason, 'below-threshold');
  assert.equal(record.input, 'CC');
  assert.equal(record.output, 'CCO');
  assert.deepEqual(record.metrics, { input: 0, output: 1, delta: 1, threshold: 0, strictThreshold: 1 });

  const summary = svc.summary();
  assert.equal(summary.perTask['mol-hbd'].total, 1);
  assert.equal(summary.perTask['mol-hbd'].hitRatio, 0);
  assert.equal(summary.perTask['mol-hbd'].failures['below-threshold'], 1);
  assert.equal(summary.overall.total, 1);

  const listed = svc.records();
  assert.equal(listed.length, 1);
  listed.push({ taskId: 'tamper' });
  assert.equal(svc.records().length, 1, 'records() 返回副本，外部改写不应污染内部记录');
});

test('registerTask rejects unknown kinds, missing properties and bad thresholds', () => {
  const { ctx } = fakeCtx();
  const svc = apply(ctx);
  assert.throws(() => svc.registerTask({ taskId: 'x', kind: 'protein', input: 'CC' }), TypeError);
  assert.throws(() => svc.registerTask({ taskId: 'x', kind: 'molecule', input: 'CC' }), TypeError);
  assert.throws(
    () => svc.registerTask({ taskId: 'x', kind: 'sequence', input: 'AAAA', property: 'hbd' }),
    TypeError,
  );
  assert.throws(
    () => svc.registerTask({ taskId: 'x', kind: 'molecule', input: 'CC', property: 'hbd', direction: 'up' }),
    TypeError,
  );
  assert.throws(
    () => svc.registerTask({ taskId: '', kind: 'molecule', input: 'CC', property: 'hbd' }),
    TypeError,
  );
  assert.throws(
    () => svc.registerTask({ taskId: 'x', kind: 'molecule', input: 'CC', property: 'hbd', threshold: 'zero' }),
    TypeError,
  );
});

test('evaluate on an unregistered task records invalid instead of throwing', () => {
  const { ctx } = fakeCtx();
  const svc = apply(ctx);
  const record = svc.evaluate({ taskId: 'missing', output: 'CCO' });
  assert.equal(record.valid, false);
  assert.match(record.reason, /^invalid/);
  assert.equal(svc.records().length, 1);
  assert.equal(svc.summary().overall.failures.invalid, 1);
});

test('registerJudge overrides the builtin judge and preserves oracle metrics', () => {
  const { ctx } = fakeCtx();
  const svc = apply(ctx);
  svc.registerTask({ taskId: 'oracle-task', kind: 'custom', input: 'CCO' });
  let seenInput = null;
  svc.registerJudge('oracle-task', ({ input, output }) => {
    seenInput = input;
    if (output === 'BAD') return { valid: false, success: false, reason: 'invalid', metrics: {} };
    const hit = output === 'HIT-1';
    return { valid: true, success: hit, reason: hit ? 'hit' : 'no-change', metrics: { oracle: true } };
  });

  const hit = svc.evaluate({ taskId: 'oracle-task', output: 'HIT-1' });
  assert.equal(seenInput, 'CCO', 'oracle 必须收到登记的 x_in');
  assert.equal(hit.success, true);
  assert.equal(hit.feedback, true);
  assert.equal(hit.metrics.oracle, true);

  const miss = svc.evaluate({ taskId: 'oracle-task', output: 'NOPE' });
  assert.equal(miss.success, false);
  assert.equal(miss.reason, 'no-change');

  const bad = svc.evaluate({ taskId: 'oracle-task', output: 'BAD' });
  assert.equal(bad.valid, false);
  assert.match(bad.reason, /^invalid/);

  // The oracle also overrides an already-registered builtin task.
  svc.registerTask({ taskId: 'mol-hbd', kind: 'molecule', input: 'CC', property: 'hbd', threshold: 0, strictThreshold: 1 });
  svc.registerJudge('mol-hbd', () => ({ valid: true, success: true, feedback: false, reason: 'hit', metrics: { oracle: true } }));
  const overridden = svc.evaluate({ taskId: 'mol-hbd', output: 'CCO' });
  assert.equal(overridden.success, true);
  assert.equal(overridden.feedback, false, 'oracle 显式给出的 D 判定优先');
  assert.equal(overridden.metrics.oracle, true);
});

test('reset clears records, tasks and judges', () => {
  const { ctx } = fakeCtx();
  const svc = apply(ctx);
  svc.registerTask({ taskId: 'mol-hbd', kind: 'molecule', input: 'CC', property: 'hbd', threshold: 0 });
  svc.registerJudge('mol-hbd', () => true);
  svc.evaluate({ taskId: 'mol-hbd', output: 'CCO' });
  assert.equal(svc.records().length, 1);

  svc.reset();
  assert.equal(svc.records().length, 0);
  assert.equal(svc.summary().overall.total, 0);
  assert.deepEqual(svc.listJudges(), []);
  const afterReset = svc.evaluate({ taskId: 'mol-hbd', output: 'CCO' });
  assert.equal(afterReset.reason, 'invalid-unknown-task', 'reset 后任务登记失效，必须显式重新登记');
});

// ---------- real event path (fake ctx, real event shape) ----------

test('session/event auto-evaluates the assistant last non-empty line exactly once', () => {
  const { ctx, emitSessionEvent } = fakeCtx();
  const svc = apply(ctx);
  svc.registerTask({
    taskId: 'mol-live',
    kind: 'molecule',
    input: 'CC',
    property: 'hbd',
    direction: 'increase',
    threshold: 0,
    strictThreshold: 1,
  });

  emitSessionEvent(assistantEvent('我先分析一下。\nCCO'));
  const records = svc.records();
  assert.equal(records.length, 1, '每个 assistant 消息只产生一条自动判定记录');
  assert.equal(records[0].taskId, 'mol-live');
  assert.equal(records[0].input, 'CC');
  assert.equal(records[0].output, 'CCO');
  assert.equal(records[0].valid, true);
  assert.equal(records[0].success, false);
  assert.equal(records[0].feedback, true);

  emitSessionEvent({ type: 'user/message', data: { content: 'CCO' } });
  assert.equal(svc.records().length, 1, 'user/message 不参与判定');

  emitSessionEvent(assistantEvent('   \n\n'));
  assert.equal(svc.records().length, 1, '没有候选文本时不写记录');

  emitSessionEvent(assistantEvent('`OCCO`', 1, 2));
  const after = svc.records();
  assert.equal(after.length, 2);
  assert.equal(after[1].output, 'OCCO');
  assert.equal(after[1].success, true);

  assert.equal(svc.summary().perTask['mol-live'].hitRatio, 1 / 2);
});

test('auto evaluation matches the candidate to a task by kind, newest registration first', () => {
  const { ctx, emitSessionEvent } = fakeCtx();
  const svc = apply(ctx);
  svc.registerTask({ taskId: 'mol-a', kind: 'molecule', input: 'CC', property: 'hbd', threshold: 0 });
  svc.registerTask({ taskId: 'seq-a', kind: 'sequence', input: 'VVVVVVVVV', property: 'helixFraction', threshold: 0 });
  svc.registerTask({ taskId: 'seq-b', kind: 'sequence', input: 'AAAAAAAAA', property: 'length', threshold: 0 });

  emitSessionEvent(assistantEvent('AAAAAAAAA'));
  assert.equal(svc.records().at(-1).taskId, 'seq-b', '同类任务取最近一次登记');

  emitSessionEvent(assistantEvent('CCO'));
  assert.equal(svc.records().at(-1).taskId, 'mol-a');

  emitSessionEvent(assistantEvent('!!!'));
  const fallback = svc.records().at(-1);
  assert.equal(fallback.valid, false, '无法识别的候选仍须留下无效记录，不能静默丢弃');
  assert.match(fallback.reason, /^invalid/);
});

// ---------- real-host runtime check ----------

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  void entryId;
  // 宿主可能省略 role（真实 harness 确实省略）；省略时按 Entry 绑定的角色验收，不作为失败。
  if (role !== undefined) {
    assert.equal(role, 'evaluationFeedback', 'Entry 必须按 evaluationFeedback 角色验收');
  }
  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc, `真实 Profile 必须由已安装插件提供服务 ${SERVICE_NAME}`);
  for (const method of ['registerTask', 'registerJudge', 'evaluate', 'summary', 'records', 'reset']) {
    assert.equal(typeof svc[method], 'function', `${SERVICE_NAME}.${method} 必须是真实可调用方法`);
  }
  svc.reset();

  // 1. 小分子判定器：属性差分 + D/E 两档阈值。
  svc.registerTask({
    taskId: 'mol-hbd',
    kind: 'molecule',
    input: 'CC',
    property: 'hbd',
    direction: 'increase',
    threshold: 0,
    strictThreshold: 1,
  });

  const below = svc.evaluate({ taskId: 'mol-hbd', output: 'CCO' });
  assert.equal(below.valid, true);
  assert.equal(below.input, 'CC');
  assert.equal(below.output, 'CCO');
  assert.equal(below.success, false, 'Δ=1 未超过 E 阈值 1');
  assert.equal(below.feedback, true, 'Δ=1 超过 D 阈值 0');
  assert.equal(below.reason, 'below-threshold');
  assert.equal(below.metrics.input, 0);
  assert.equal(below.metrics.output, 1);
  assert.equal(below.metrics.delta, 1);
  assert.equal(below.metrics.threshold, 0);
  assert.equal(below.metrics.strictThreshold, 1);

  const noChange = svc.evaluate({ taskId: 'mol-hbd', output: 'CC' });
  assert.equal(noChange.reason, 'no-change');
  assert.equal(noChange.feedback, false);

  const invalid = svc.evaluate({ taskId: 'mol-hbd', output: 'C1CC' });
  assert.equal(invalid.valid, false, '未闭合环必须记为无效');
  assert.match(invalid.reason, /^invalid/);

  const hit = svc.evaluate({ taskId: 'mol-hbd', output: 'OCCO' });
  assert.equal(hit.success, true);
  assert.equal(hit.metrics.output, 2);

  svc.registerTask({ taskId: 'mol-loose', kind: 'molecule', input: 'CC', property: 'hbd', direction: 'increase', threshold: 0 });
  const looseHit = svc.evaluate({ taskId: 'mol-loose', output: 'CCO' });
  assert.equal(looseHit.success, true);
  assert.equal(looseHit.metrics.strictThreshold, 0);

  svc.registerTask({
    taskId: 'mol-ring',
    kind: 'molecule',
    input: 'C1CCCCC1',
    property: 'ringCount',
    direction: 'increase',
    threshold: 0,
  });
  const ring = svc.evaluate({ taskId: 'mol-ring', output: 'C1CCC2CCCCC2C1' });
  assert.equal(ring.valid, true);
  assert.equal(ring.metrics.input, 1);
  assert.equal(ring.metrics.output, 2);
  assert.equal(ring.success, true);

  // 2. 序列判定器。
  svc.registerTask({
    taskId: 'seq-helix',
    kind: 'sequence',
    input: 'VVVVVVVVV',
    property: 'helixFraction',
    direction: 'increase',
    threshold: 0,
  });
  const helix = svc.evaluate({ taskId: 'seq-helix', output: 'AAAAAAAAA' });
  assert.equal(helix.valid, true);
  assert.equal(helix.metrics.delta, 1);
  assert.equal(helix.success, true);

  const badSeq = svc.evaluate({ taskId: 'seq-helix', output: 'AAAX' });
  assert.equal(badSeq.valid, false);
  assert.match(badSeq.reason, /^invalid/);

  svc.registerTask({
    taskId: 'seq-len',
    kind: 'sequence',
    input: 'VVVVVVVVV',
    property: 'length',
    direction: 'increase',
    threshold: 0,
  });
  const longer = svc.evaluate({ taskId: 'seq-len', output: 'AAAAAAAAAA' });
  assert.equal(longer.metrics.input, 9);
  assert.equal(longer.metrics.output, 10);
  assert.equal(longer.success, true);

  // 3. 宿主注入 oracle。
  let oracleInput = null;
  svc.registerTask({ taskId: 'oracle-task', kind: 'custom', input: 'CCO' });
  svc.registerJudge('oracle-task', ({ input, output }) => {
    oracleInput = input;
    if (output === 'BAD') return { valid: false, success: false, reason: 'invalid', metrics: {} };
    const isHit = output === 'HIT-1';
    return { valid: true, success: isHit, reason: isHit ? 'hit' : 'no-change', metrics: { oracle: true } };
  });
  const oracleHit = svc.evaluate({ taskId: 'oracle-task', output: 'HIT-1' });
  assert.equal(oracleInput, 'CCO');
  assert.equal(oracleHit.success, true);
  assert.equal(oracleHit.feedback, true);
  assert.equal(oracleHit.metrics.oracle, true);
  const oracleMiss = svc.evaluate({ taskId: 'oracle-task', output: 'NOPE' });
  assert.equal(oracleMiss.success, false);
  assert.equal(oracleMiss.reason, 'no-change');
  const oracleInvalid = svc.evaluate({ taskId: 'oracle-task', output: 'BAD' });
  assert.equal(oracleInvalid.valid, false);

  // 4. 聚合：未进入分母的无效输出、按任务分组、失败分类。
  const summary = svc.summary();
  assert.equal(summary.perTask['mol-hbd'].total, 4);
  assert.ok(approx(summary.perTask['mol-hbd'].hitRatio, 1 / 3));
  assert.equal(summary.perTask['mol-hbd'].failures.invalid, 1);
  assert.equal(summary.perTask['mol-hbd'].failures['no-change'], 1);
  assert.equal(summary.perTask['mol-hbd'].failures['below-threshold'], 1);
  assert.equal(summary.perTask['mol-hbd'].failures.hit, 1);
  assert.equal(summary.perTask['seq-helix'].total, 2);
  assert.equal(summary.perTask['seq-helix'].hitRatio, 1);
  assert.equal(summary.perTask['oracle-task'].total, 3);
  assert.ok(approx(summary.perTask['oracle-task'].hitRatio, 1 / 2));
  assert.equal(summary.overall.total, 12);
  assert.ok(approx(summary.overall.hitRatio, 6 / 9));
  assert.equal(summary.overall.failures.invalid, 3);

  svc.registerTask({ taskId: 'mol-only-invalid', kind: 'molecule', input: 'CC', property: 'hbd', direction: 'increase', threshold: 0 });
  svc.evaluate({ taskId: 'mol-only-invalid', output: 'C1CC' });
  const empty = svc.summary().perTask['mol-only-invalid'];
  assert.equal(empty.total, 1);
  assert.equal(empty.hitRatio, null, '没有有效编辑时命中率为 null');
  assert.equal(empty.failures.invalid, 1);

  const invalidRecords = svc.records().filter((record) => record.taskId === 'mol-hbd' && record.valid === false);
  assert.equal(invalidRecords.length, 1);
  assert.equal(invalidRecords[0].output, 'C1CC');

  // 5. 真实 session/event 通路：不手工调用 evaluate，只提交 assistant/message。
  assert.equal(typeof ctx.sessions?.create, 'function', '真实 Profile 必须提供 ctx.sessions.create');
  svc.reset();
  svc.registerTask({
    taskId: 'mol-live',
    kind: 'molecule',
    input: 'CC',
    property: 'hbd',
    direction: 'increase',
    threshold: 0,
    strictThreshold: 1,
  });
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  try {
    session.append(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: {
          id: 'runtime-check-1',
          role: 'assistant',
          content: [{ type: 'text', text: '候选：\nCCO' }],
          source: { kind: 'model', provider: 'selftest', model: 'deterministic' },
        },
        stream: [],
      },
      { surfaceOp: 'append' },
    );
  } finally {
    if (typeof session.dispose === 'function') session.dispose();
  }
  const live = svc.records().filter((record) => record.taskId === 'mol-live');
  assert.equal(live.length, 1, '真实 assistant/message 只应产生一条自动判定记录');
  assert.equal(live[0].input, 'CC');
  assert.equal(live[0].output, 'CCO');
  assert.equal(live[0].valid, true);
  assert.equal(live[0].success, false);
  assert.equal(live[0].feedback, true);
  assert.equal(svc.summary().perTask['mol-live'].hitRatio, 0);

  svc.reset();
}