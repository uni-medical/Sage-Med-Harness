// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, __test } from './index.mjs';

const {
  macroF1,
  microF1,
  auroc,
  aupr,
  bootstrapCI,
  pairedTTest,
  subgroupMetrics,
  ablationDelta,
  caseAgreement,
  createService,
} = __test;

const SERVICE_NAME = 'momaEvalService';

test('macroF1 on hand-computed three-class example', () => {
  const yTrue = ['a', 'a', 'b', 'b', 'c', 'c'];
  const yPred = ['a', 'b', 'b', 'b', 'c', 'a'];
  // class a: tp=1 fp=1 fn=1 -> 2/4=0.5 ; class b: tp=2 fp=1 fn=0 -> 4/5=0.8 ; class c: tp=1 fp=0 fn=1 -> 2/3
  const expected = (0.5 + 0.8 + 2 / 3) / 3;
  assert.ok(Math.abs(macroF1(yTrue, yPred) - expected) < 1e-12);
});

test('microF1 equals accuracy for single-label multiclass', () => {
  const yTrue = ['a', 'a', 'b', 'b', 'c', 'c'];
  const yPred = ['a', 'b', 'b', 'b', 'c', 'a'];
  assert.ok(Math.abs(microF1(yTrue, yPred) - 4 / 6) < 1e-12);
});

test('macroF1 rejects mismatched lengths and empty input', () => {
  assert.throws(() => macroF1(['a'], ['a', 'b']), RangeError);
  assert.throws(() => macroF1([], []), RangeError);
});

test('auroc matches hand-computed ranking with ties', () => {
  const yTrue = ['neg', 'pos', 'pos', 'neg'];
  const yScore = [0.1, 0.4, 0.4, 0.8];
  // pos ranks: 2.5 and 2.5 -> rankSum 5 ; nPos=2 nNeg=2 -> (5 - 3)/4 = 0.5
  assert.ok(Math.abs(auroc(yTrue, yScore) - 0.5) < 1e-12);
});

test('auroc on mixed evidence is 0.5 (two of four pos/neg pairs correct)', () => {
  const yTrue = ['neg', 'pos', 'pos', 'neg'];
  const yScore = [0.9, 0.8, 0.2, 0.1];
  // 升序：0.1(neg,1) | 0.2(pos,2) | 0.8(pos,3) | 0.9(neg,4)
  // pos 秩和 = 2 + 3 = 5 -> (5 - 3) / 4 = 0.5
  // 逐对核对：pos0.8 只高于 neg0.1；pos0.2 不高于任何 neg。2/4 = 0.5。
  assert.ok(Math.abs(auroc(yTrue, yScore) - 0.5) < 1e-12);
});

test('auroc rejects single-class labels', () => {
  assert.throws(() => auroc(['pos', 'pos'], [0.1, 0.2]), RangeError);
});

test('aupr on perfect separation equals 1', () => {
  const yTrue = ['neg', 'neg', 'pos', 'pos'];
  const yScore = [0.1, 0.2, 0.8, 0.9];
  assert.ok(Math.abs(aupr(yTrue, yScore) - 1) < 1e-12);
});

test('aupr averages precision over tied score groups and drops on reversal', () => {
  // 并列档：pos 与 neg 同为 0.5，档内精确率 1/2，唯一正例取该档 -> 0.5
  assert.ok(Math.abs(aupr(['pos', 'neg', 'neg'], [0.5, 0.5, 0.2]) - 0.5) < 1e-12);
  // 反序：两个负例在前，正例依次在精确率 1/3、2/4 处被检索 -> (1/3 + 1/2) / 2
  const reversed = aupr(['pos', 'pos', 'neg', 'neg'], [0.1, 0.2, 0.8, 0.9]);
  assert.ok(Math.abs(reversed - (1 / 3 + 0.5) / 2) < 1e-12);
  assert.ok(reversed < 0.5 && reversed >= 0);
});

test('bootstrapCI is deterministic for a fixed seed and brackets the point estimate', () => {
  const rows = [
    { label: 'a', prediction: 'a' },
    { label: 'a', prediction: 'b' },
    { label: 'b', prediction: 'b' },
    { label: 'b', prediction: 'b' },
  ];
  const fn = (idx) => microF1(idx.map((i) => rows[i].label), idx.map((i) => rows[i].prediction));
  const first = bootstrapCI(fn, rows.length, { iterations: 50, seed: 7 });
  const second = bootstrapCI(fn, rows.length, { iterations: 50, seed: 7 });
  assert.deepEqual(first, second);
  assert.ok(first.lower <= first.upper);
  assert.ok(first.lower >= 0 && first.upper <= 1);
});

test('bootstrapCI rejects invalid iteration counts', () => {
  assert.throws(() => bootstrapCI(() => 0, 3, { iterations: 0 }), RangeError);
});

test('pairedTTest on identical vectors yields t=0 and p=1', () => {
  const r = pairedTTest([0.5, 0.6, 0.7], [0.5, 0.6, 0.7]);
  assert.equal(r.t, 0);
  assert.equal(r.p, 1);
  assert.equal(r.df, 2);
});

test('pairedTTest detects a consistent positive shift', () => {
  const r = pairedTTest([0.9, 0.8, 0.85, 0.95], [0.5, 0.4, 0.45, 0.55]);
  assert.ok(r.t > 0);
  assert.ok(r.p < 0.01);
});

test('pairedTTest rejects too few pairs', () => {
  assert.throws(() => pairedTTest([1], [2]), RangeError);
});

test('subgroupMetrics splits by group key', () => {
  const rows = [
    { sex: 'f', label: 'a', prediction: 'a' },
    { sex: 'f', label: 'a', prediction: 'b' },
    { sex: 'm', label: 'b', prediction: 'b' },
  ];
  const out = subgroupMetrics(rows, { groupKey: 'sex', metric: 'microF1' });
  assert.ok(Math.abs(out.f - 0.5) < 1e-12);
  assert.ok(Math.abs(out.m - 1) < 1e-12);
});

test('subgroupMetrics rejects records missing the group key', () => {
  assert.throws(() => subgroupMetrics([{ label: 'a', prediction: 'a' }], { groupKey: 'sex', metric: 'microF1' }), TypeError);
});

test('ablationDelta reports direction of change', () => {
  const baseline = [
    { label: 'a', prediction: 'a' },
    { label: 'b', prediction: 'b' },
  ];
  const variant = [
    { label: 'a', prediction: 'b' },
    { label: 'b', prediction: 'b' },
  ];
  const out = ablationDelta(baseline, variant, 'microF1');
  assert.equal(out.baseline, 1);
  assert.ok(Math.abs(out.variant - 0.5) < 1e-12);
  assert.ok(out.delta < 0);
});

test('caseAgreement separates shared, specialist-only and aggregator-only terms', () => {
  const out = caseAgreement('no pneumothorax effusion', 'no pneumothorax cardiomegaly');
  // 分词按长度 > 2 过滤，"no" 这类两字符词不参与比较，交集只剩 pneumothorax。
  assert.deepEqual(out.shared, ['pneumothorax']);
  assert.deepEqual(out.specialistOnly, ['effusion']);
  assert.deepEqual(out.aggregatorOnly, ['cardiomegaly']);
  assert.ok(Math.abs(out.adoptionRate - 0.5) < 1e-12);
});

test('caseAgreement rejects empty text', () => {
  assert.throws(() => caseAgreement('', 'text'), TypeError);
});

test('service records and evaluates deterministically', () => {
  const svc = createService();
  svc.record({ sessionId: 's1', type: 'step/end' });
  assert.equal(svc.records().length, 1);
  const res = svc.evaluate({
    kind: 'classification',
    metric: 'microF1',
    records: [
      { label: 'a', prediction: 'a' },
      { label: 'b', prediction: 'a' },
    ],
  });
  assert.ok(Math.abs(res.value - 0.5) < 1e-12);
  assert.equal(svc.evaluations().length, 1);
  assert.throws(() => svc.evaluate({ kind: 'unknown' }), RangeError);
  assert.equal(svc.evaluations().length, 1);
});

function fakeContext() {
  const services = new Map();
  const listeners = [];
  const ctx = {
    reflect: {
      get(name) {
        return services.get(name);
      },
    },
    provide(name, value) {
      if (services.has(name)) throw new Error('service "' + name + '" has been registered');
      services.set(name, value);
    },
    on(name, listener) {
      listeners.push({ name, listener });
      return () => {};
    },
  };
  return { ctx, services, listeners };
}

test('apply is idempotent on one context and records only terminal session events', () => {
  const { ctx, services, listeners } = fakeContext();
  const first = apply(ctx, {});
  const second = apply(ctx, {});
  assert.equal(first, second, 'repeated apply must reuse the same service instance');
  assert.equal(services.size, 1, 'repeated apply must not provide the service twice');
  assert.equal(listeners.length, 1, 'repeated apply must not double-subscribe to session events');
  assert.equal(listeners[0].name, 'session/event');

  listeners[0].listener({ id: 'session-a' }, { type: 'step/start' });
  listeners[0].listener({ id: 'session-a' }, { type: 'step/end' });
  listeners[0].listener({ id: 'session-a' }, { type: 'turn/end' });
  listeners[0].listener({ id: 'session-a' }, null);
  assert.deepEqual(first.records().map((row) => row.type), ['step/end', 'turn/end']);
  assert.ok(first.records().every((row) => row.sessionId === 'session-a'));
});

test('apply rejects a missing context', () => {
  assert.throws(() => apply(undefined, {}), TypeError);
});

/** 读取宿主已注册的评价服务：优先反射层，其次扫描服务表（不调用 apply）。 */
function discoverService(ctx) {
  const direct = ctx && ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined;
  if (direct && typeof direct.evaluate === 'function' && typeof direct.evaluations === 'function') {
    return { name: SERVICE_NAME, service: direct };
  }
  const store = ctx && ctx.reflect && ctx.reflect.store;
  if (store) {
    for (const key of Reflect.ownKeys(store)) {
      const impl = store[key];
      const value = impl && impl.value;
      if (!value || typeof value !== 'object') continue;
      if (typeof value.evaluate !== 'function' || typeof value.evaluations !== 'function') continue;
      if (/eval/i.test(String(impl.name))) return { name: String(impl.name), service: value };
    }
  }
  return undefined;
}

export async function runtimeCheck(ctx, assert, options = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'ctx is required');
  if (options && options.role) assert.equal(options.role, 'evaluationFeedback', 'entry role must stay evaluationFeedback');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create is required');
  assert.equal(typeof ctx.agents.create, 'function', 'native agent creation must stay available');
  assert.equal(typeof ctx.agents.resume, 'function', 'native agent resume must stay available');
  assert.equal(typeof ctx.agents.setFactory, 'function', 'the native factory slot must not be shadowed');

  const found = discoverService(ctx);
  assert.ok(found, 'the installed plugin must register a readable evaluation service on the host context');
  const { name, service } = found;
  assert.ok(/eval/i.test(name), 'service name must keep an evaluation-specific prefix, got ' + name);
  assert.equal(typeof service.records, 'function', 'service must expose records()');
  assert.equal(typeof service.evaluations, 'function', 'service must expose evaluations()');

  const recordBase = service.records().length;
  const evaluationBase = service.evaluations().length;

  // 真实宿主的 session/event 采样：非终态事件不记录，终态事件按会话归属记录一次。
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, 'host must create a real session');
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });

  await new Promise((resolve) => setTimeout(resolve, 50));

  const sampled = service.records().slice(recordBase).filter((row) => row && row.sessionId === session.id);
  assert.equal(sampled.length, 1, 'the mechanism must sample exactly one terminal event from the real session');
  assert.equal(sampled[0].type, 'step/end');
  assert.ok(
    !service.records().some((row) => row && row.type === 'step/start'),
    'non-terminal events must not be recorded as evaluation samples',
  );

  const macro = service.evaluate({
    kind: 'classification',
    metric: 'macroF1',
    records: [
      { label: 'negative', prediction: 'negative' },
      { label: 'minor', prediction: 'minor' },
      { label: 'serious', prediction: 'minor' },
      { label: 'negative', prediction: 'serious' },
      { label: 'serious', prediction: 'serious' },
      { label: 'minor', prediction: 'minor' },
    ],
  });
  assert.ok(Math.abs(macro.value - (2 / 3 + 0.8 + 0.5) / 3) < 1e-9, 'macroF1 must match the hand-computed value');

  const ablation = service.evaluate({
    kind: 'ablation',
    metric: 'microF1',
    baseline: [
      { label: 'negative', prediction: 'negative' },
      { label: 'minor', prediction: 'minor' },
      { label: 'serious', prediction: 'minor' },
      { label: 'negative', prediction: 'serious' },
    ],
    variant: [
      { label: 'negative', prediction: 'negative' },
      { label: 'minor', prediction: 'minor' },
      { label: 'serious', prediction: 'serious' },
      { label: 'negative', prediction: 'serious' },
    ],
  });
  assert.ok(Math.abs(ablation.comparison.delta - 0.25) < 1e-9, 'ablation must report the multimodal gain');
  assert.equal(service.evaluations().length, evaluationBase + 2, 'every successful evaluation must be readable');

  let rejected = false;
  try {
    service.evaluate({ kind: 'not-a-real-evaluation' });
  } catch {
    rejected = true;
  }
  assert.ok(rejected, 'unknown evaluation kind must be rejected');
  assert.equal(service.evaluations().length, evaluationBase + 2, 'a rejected evaluation must not be recorded');
}