// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  dot,
  l2normalize,
  pcaComponents,
  projectWithPca,
  lsrRerank,
  kvCacheBudget,
  randomRotation,
  applyMatrix,
  scalarQuantize,
  scalarDequantize,
  quantizedInnerProductError,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
});

test('dot basic and errors', () => {
  assert.equal(dot([1, 2, 3], [4, 5, 6]), 32);
  assert.throws(() => dot([1], [1, 2]), RangeError);
  assert.throws(() => dot([1, NaN], [1, 1]), TypeError);
  assert.throws(() => dot(null, [1]), TypeError);
});

test('l2normalize unit length and errors', () => {
  const v = l2normalize([3, 4]);
  assert.ok(Math.abs(v[0] - 0.6) < 1e-12);
  assert.ok(Math.abs(v[1] - 0.8) < 1e-12);
  assert.throws(() => l2normalize([0, 0]), RangeError);
  assert.throws(() => l2normalize([]), TypeError);
});

test('pcaComponents recovers dominant direction', () => {
  // 去均值后 x 方向方差远大于 y 方向且两轴不相关（协方差为 0），主方向才与 x 轴重合
  const rows = [
    [10, 1],
    [-10, 1],
    [9, -1],
    [-9, -1],
  ];
  const { components, mean } = pcaComponents(rows, 1, { seed: 7 });
  assert.equal(components.length, 1);
  assert.equal(mean.length, 2);
  const c = components[0];
  assert.ok(Math.abs(Math.abs(c[0]) - 1) < 1e-9, `c[0]=${c[0]}`);
  assert.ok(Math.abs(c[1]) < 1e-9, `c[1]=${c[1]}`);
  assert.ok(Math.abs(Math.hypot(c[0], c[1]) - 1) < 1e-12, 'component must be unit length');
});

test('pcaComponents rejects bad input', () => {
  assert.throws(() => pcaComponents([], 1), TypeError);
  assert.throws(() => pcaComponents([[1, 2]], 0), RangeError);
  assert.throws(() => pcaComponents([[1, 2], [1]], 1), RangeError);
  assert.throws(() => pcaComponents([[1, 2]], 3), RangeError);
});

test('projectWithPca dimension checks', () => {
  const model = { components: [[1, 0]], mean: [0, 0] };
  assert.deepEqual(projectWithPca([3, 4], model), [3]);
  assert.throws(() => projectWithPca([1], model), RangeError);
  assert.throws(() => projectWithPca([1, 2], null), TypeError);
});

test('lsrRerank ranks aligned doc first', () => {
  const query = [1, 0, 0, 0];
  const docs = [
    { id: 'orthogonal', vector: [0, 1, 0, 0] },
    { id: 'aligned', vector: [1, 0, 0, 0] },
    { id: 'opposite', vector: [-1, 0, 0, 0] },
    { id: 'mixed', vector: [0.7, 0.7, 0, 0] },
  ];
  const hits = lsrRerank(query, docs, { dim: 2, topK: 2, seed: 3 });
  assert.equal(hits.length, 2);
  assert.equal(hits[0].id, 'aligned');
  assert.equal(hits[0].rank, 1);
  assert.ok(hits[0].score >= hits[1].score);
});

test('lsrRerank rejects bad input', () => {
  assert.throws(() => lsrRerank([], [{ id: 'a', vector: [1] }]), TypeError);
  assert.throws(() => lsrRerank([1], []), TypeError);
  assert.throws(() => lsrRerank([1], [{ id: 'a', vector: [1, 2] }]), RangeError);
  assert.throws(() => lsrRerank([1], [{ id: 'a', vector: [1] }], { topK: 0 }), RangeError);
});

test('kvCacheBudget arithmetic', () => {
  const b = kvCacheBudget({ tokens: 1000, layers: 2, heads: 4, headDim: 8, bitsPerChannel: 3 });
  assert.equal(b.channels, 1000 * 2 * 4 * 8 * 2);
  assert.equal(b.fp16Bytes, b.channels * 2);
  assert.equal(b.quantBytes, Math.ceil((b.channels * 3) / 8));
  assert.ok(b.ratio > 5 && b.ratio < 6);
  assert.throws(() => kvCacheBudget({ tokens: 0, layers: 1, heads: 1, headDim: 1 }), RangeError);
  assert.throws(() => kvCacheBudget({ tokens: 1, layers: 1, heads: 1, headDim: 1, bitsPerChannel: 0 }), RangeError);
});

test('randomRotation is orthogonal and deterministic', () => {
  const m1 = randomRotation(4, 99);
  const m2 = randomRotation(4, 99);
  assert.deepEqual(m1, m2);
  // 检查行正交
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      const d = dot(m1[i], m1[j]);
      const expected = i === j ? 1 : 0;
      assert.ok(Math.abs(d - expected) < 1e-9, `row ${i},${j} dot=${d}`);
    }
  }
});

test('applyMatrix preserves norm', () => {
  const m = randomRotation(3, 5);
  const v = [1, 2, 3];
  const out = applyMatrix(m, v);
  const n1 = Math.sqrt(dot(v, v));
  const n2 = Math.sqrt(dot(out, out));
  assert.ok(Math.abs(n1 - n2) < 1e-9);
  assert.throws(() => applyMatrix([[1]], [1, 2]), RangeError);
});

test('scalarQuantize roundtrip bounded error', () => {
  const v = [0.5, -0.25, 0.125, 0];
  const { codes, scale } = scalarQuantize(v, 4);
  const back = scalarDequantize(codes, scale);
  for (let i = 0; i < v.length; i++) {
    assert.ok(Math.abs(back[i] - v[i]) <= scale / 2 + 1e-12);
  }
  assert.throws(() => scalarQuantize([], 4), TypeError);
  assert.throws(() => scalarQuantize([1], 0), RangeError);
  assert.throws(() => scalarQuantize([1], 17), RangeError);
});

test('scalarQuantize zero vector', () => {
  const { codes, scale } = scalarQuantize([0, 0], 4);
  assert.deepEqual(codes, [0, 0]);
  assert.equal(scale, 0);
});

test('quantizedInnerProductError reports finite relative error', () => {
  const x = [1, 2, 3, 4];
  const y = [0.5, -0.5, 0.25, 1];
  const r = quantizedInnerProductError(x, y, 8);
  assert.ok(Number.isFinite(r.relativeError));
  assert.ok(r.relativeError >= 0);
  assert.throws(() => quantizedInnerProductError([1], [1, 2], 8), RangeError);
});

test('apply registers prefixed context and service', () => {
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      context(spec) {
        contexts.push(spec);
      },
    },
    provide(key, value) {
      provided[key] = value;
    },
  };
  const svc = apply(fakeCtx, { dim: 2, topK: 1, bitsPerChannel: 3 });
  assert.equal(contexts.length, 1);
  assert.ok(contexts[0].name.startsWith('amarNetCtx.'));
  assert.equal(typeof contexts[0].text, 'function');
  assert.ok(provided['amarNetCtxService']);
  const before = contexts[0].text();
  assert.ok(before.includes('no retrieval performed yet'));
  svc.retrieve([1, 0, 0, 0], [
    { id: 'a', vector: [1, 0, 0, 0] },
    { id: 'b', vector: [0, 1, 0, 0] },
  ]);
  svc.budget({ tokens: 10, layers: 1, heads: 1, headDim: 2 });
  const after = contexts[0].text();
  assert.ok(after.includes('LSR retrieval'));
  assert.ok(after.includes('KV cache budget'));
  assert.notEqual(before, after);
});

test('apply rejects missing ctx', () => {
  assert.throws(() => apply(null), TypeError);
});

// ---------- 真实 DSH Profile 运行时检查 ----------
const LSR_RE = /(lsr|statevector|retriev)/i;
const KV_RE = /(kv[\s_-]*cache|quantiz|bit[\s_-]*channel)/i;

/** 只取真实系统已注册的动态记忆上下文（text 必须是字符串）。 */
function memoryContexts(assembled) {
  const parts = Array.isArray(assembled?.contexts) ? assembled.contexts : [];
  return parts.filter(
    (part) => typeof part?.text === 'string' && (LSR_RE.test(part.text) || KV_RE.test(part.text))
  );
}

function memoryText(assembled) {
  return memoryContexts(assembled)
    .map((part) => String(part.text))
    .join('\n');
}

function occurrences(hay, needle) {
  return String(hay).split(String(needle)).length - 1;
}

function hasNumericBudgetLine(text) {
  return String(text)
    .split('\n')
    .some((line) => KV_RE.test(line) && /\d/.test(line));
}

/**
 * 读取宿主已安装实例注册的记忆服务：从动态上下文名前缀推导服务名，
 * 再经 ctx.reflect.get 读取；不枚举 reflect.store（键为 Symbol），也不重新 apply。
 */
function installedMemoryService(ctx, assembled) {
  if (!ctx.reflect || typeof ctx.reflect.get !== 'function') return undefined;
  const candidates = [];
  for (const part of memoryContexts(assembled)) {
    const name = String(part?.name || '');
    const prefix = name.includes('.') ? name.split('.')[0] : '';
    if (prefix) candidates.push(prefix + 'Service', prefix);
  }
  candidates.push('amarNetCtxService', 'amarNetCtx');
  const seen = new Set();
  for (const name of candidates) {
    if (!name || seen.has(name)) continue;
    seen.add(name);
    let value;
    try {
      value = ctx.reflect.get(name);
    } catch {
      continue;
    }
    if (
      value &&
      typeof value.retrieve === 'function' &&
      typeof value.budget === 'function' &&
      typeof value.snapshot === 'function'
    ) {
      return { name, service: value };
    }
  }
  return undefined;
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx, 'runtimeCheck: ctx required');
  // 安装验证的 native contract 阶段不传 role；只有独立检查才声明角色。
  if (role !== undefined) assert.equal(role, 'contextMemory');

  // 1) 宿主已安装实例经真实 systemPrompt 暴露动态上下文（不得再次 apply 同一插件）
  assert.ok(ctx.systemPrompt, 'systemPrompt service required');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function');

  const before = await ctx.systemPrompt.assemble({});
  const beforeText = memoryText(before);
  assert.ok(beforeText.trim().length > 0, 'installed plugin must render a non-empty memory context');
  const contextName = String(memoryContexts(before)[0]?.name || '');
  assert.match(contextName, /^amarNetCtx\./, 'dynamic memory context must carry the plugin prefix: ' + contextName);

  // 2) 真实注册的服务可经 ctx.reflect.get 读取
  const driver = installedMemoryService(ctx, before);
  assert.ok(driver, 'installed plugin must register a readable memory service');
  const svc = driver.service;
  const snapshotBefore = await svc.snapshot();
  assert.ok(
    snapshotBefore && Number.isInteger(snapshotBefore.retrievals),
    'snapshot must count real retrievals'
  );

  // 3) LSR 重排：PCA 投影 + 单位球归一化 + 平方内积 top-K
  const docs = [
    { id: 'doc-aligned', vector: [1, 0, 0, 0] },
    { id: 'doc-orthogonal', vector: [0, 1, 0, 0] },
    { id: 'doc-mixed', vector: [0.6, 0.8, 0, 0] },
  ];
  const hits = await svc.retrieve([1, 0, 0, 0], docs, { dim: 2, topK: 2 });
  assert.equal(hits.length, 2);
  assert.equal(hits[0].id, 'doc-aligned');
  assert.deepEqual(hits.map((hit) => hit.rank), [1, 2]);
  assert.ok(hits[0].score >= hits[1].score);
  assert.ok(hits[0].score >= 0 && hits[0].score <= 1 + 1e-9);

  const repeated = await svc.retrieve([1, 0, 0, 0], docs, { dim: 2, topK: 2 });
  assert.deepEqual(
    repeated.map((hit) => [hit.id, hit.score]),
    hits.map((hit) => [hit.id, hit.score]),
    'LSR ranking must be deterministic for identical inputs'
  );

  const other = await svc.retrieve([0, 1, 0, 0], docs, { dim: 2, topK: 2 });
  assert.equal(other[0].id, 'doc-orthogonal');
  assert.notEqual(other[0].id, hits[0].id);

  const clamped = await svc.retrieve([1, 0, 0, 0], docs, { dim: 2, topK: 10 });
  assert.ok(clamped.length > 0 && clamped.length <= docs.length, 'topK above candidate count must clamp');

  assert.throws(() => svc.retrieve([1], docs), RangeError, 'dimension mismatch must be rejected');

  // 4) KV-cache 量化预算：独立算术（channels = K+V）
  const spec = { tokens: 512, layers: 4, heads: 8, headDim: 64, bitsPerChannel: 3 };
  const budget = await svc.budget(spec);
  const channels = spec.tokens * spec.layers * spec.heads * spec.headDim * 2;
  assert.equal(budget.channels, channels);
  assert.equal(budget.fp16Bytes, channels * 2);
  assert.equal(budget.quantBytes, Math.ceil((channels * spec.bitsPerChannel) / 8));
  assert.ok(Math.abs(budget.ratio - budget.fp16Bytes / budget.quantBytes) < 1e-9);
  assert.equal(budget.bitsPerChannel, 3);

  const low = await svc.budget({ ...spec, bitsPerChannel: 2.5 });
  const high = await svc.budget({ ...spec, bitsPerChannel: 3.5 });
  assert.equal(low.bitsPerChannel, 2.5);
  assert.equal(high.bitsPerChannel, 3.5);
  assert.ok(low.quantBytes < high.quantBytes, 'fewer bits per channel must need fewer bytes');
  assert.ok(low.ratio > high.ratio, 'fewer bits per channel must yield a larger ratio');
  assert.throws(
    () => svc.budget({ tokens: 0, layers: 1, heads: 1, headDim: 1 }),
    RangeError,
    'non-positive token count must be rejected'
  );

  // 5) 最新状态必须立即进入下一次真实 assemble
  const after = await ctx.systemPrompt.assemble({});
  const afterText = memoryText(after);
  assert.notEqual(afterText, beforeText, 'consuming the memory service must change the assembled context');
  assert.ok(afterText.includes('doc-aligned'), 'latest retrieval hits must appear in the assembled context');
  assert.equal(occurrences(afterText, 'doc-aligned'), 1, 'each hit must be rendered once');
  assert.ok(hasNumericBudgetLine(afterText), 'assembled context must carry a numeric quantization summary');

  const snapshot = await svc.snapshot();
  assert.equal(snapshot.retrievals, snapshotBefore.retrievals + 4, 'snapshot must count every real retrieval');
  assert.equal(snapshot.lastRetrieval.hits[0]?.id, clamped[0].id);
  assert.equal(snapshot.lastBudget?.quantBytes, high.quantBytes);
}
