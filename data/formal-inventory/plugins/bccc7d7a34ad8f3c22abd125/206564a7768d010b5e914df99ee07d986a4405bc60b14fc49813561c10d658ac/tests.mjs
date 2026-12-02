// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  summarizeBundle,
  createGuidelineIndex,
  createEpisodeMemory,
  apply,
} from './index.mjs';

const SAMPLE_BUNDLE = {
  resourceType: 'Bundle',
  entry: [
    { resource: { resourceType: 'MedicationRequest', id: 'm2', status: 'active', medicationCodeableConcept: { text: 'metformin' } } },
    { resource: { resourceType: 'Condition', id: 'c1', status: 'active', code: { text: 'type 2 diabetes' } } },
    { resource: { resourceType: 'MedicationRequest', id: 'm1', status: 'active', medicationCodeableConcept: { text: 'insulin' } } },
    { resource: { resourceType: 'Patient', id: 'p1' } },
  ],
};

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
});

test('summarizeBundle is deterministic and order-independent', () => {
  const a = summarizeBundle(SAMPLE_BUNDLE);
  const shuffled = { resourceType: 'Bundle', entry: SAMPLE_BUNDLE.entry.slice().reverse() };
  const b = summarizeBundle(shuffled);
  assert.equal(a.text, b.text);
  assert.equal(a.digest, b.digest);
  assert.equal(a.counts.Condition, 1);
  assert.equal(a.counts.MedicationRequest, 2);
  assert.equal(a.counts.Patient, 1);
});

test('summarizeBundle preserves medication text verbatim', () => {
  const s = summarizeBundle(SAMPLE_BUNDLE);
  assert.ok(s.text.includes('medication=insulin'));
  assert.ok(s.text.includes('medication=metformin'));
  assert.ok(s.text.includes('code=type 2 diabetes'));
});

test('summarizeBundle rejects non-object input', () => {
  assert.throws(() => summarizeBundle(null), TypeError);
  assert.throws(() => summarizeBundle('x'), TypeError);
});

test('summarizeBundle handles empty bundle', () => {
  const s = summarizeBundle({ resourceType: 'Bundle', entry: [] });
  assert.equal(s.text, '');
  assert.deepEqual(s.structured, {});
  assert.equal(typeof s.digest, 'string');
});

test('guideline index returns empty on empty corpus', () => {
  const idx = createGuidelineIndex([]);
  assert.equal(idx.size, 0);
  assert.deepEqual(idx.query('diabetes', 3), []);
});

test('guideline index ranks by cosine and is stable on ties', () => {
  const idx = createGuidelineIndex([
    { id: 'b', text: 'diabetes follow up' },
    { id: 'a', text: 'diabetes follow up' },
    { id: 'c', text: 'unrelated text' },
  ]);
  const hits = idx.query('diabetes follow up', 2);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].id, 'a');
  assert.equal(hits[1].id, 'b');
});

test('guideline index returns empty for empty query', () => {
  const idx = createGuidelineIndex([{ id: 'a', text: 'diabetes' }]);
  assert.deepEqual(idx.query('', 3), []);
});

test('episode memory caches and recalls by patient+digest', () => {
  const mem = createEpisodeMemory();
  mem.remember('p1', 'd1', { plan: 'x' });
  const hit = mem.recall('p1', 'd1');
  assert.equal(hit.hit, true);
  assert.deepEqual(hit.value, { plan: 'x' });
  const miss = mem.recall('p1', 'd2');
  assert.equal(miss.hit, false);
  assert.equal(mem.stats.cacheHits, 1);
  assert.equal(mem.stats.cacheMisses, 1);
});

test('episode memory rejects invalid keys', () => {
  const mem = createEpisodeMemory();
  assert.throws(() => mem.remember('', 'd1', {}), TypeError);
  assert.throws(() => mem.recall('p1', ''), TypeError);
});

test('discrepancy buffer only accepts high-confidence coverage failures', () => {
  const mem = createEpisodeMemory({ bufferCapacity: 4 });
  assert.equal(mem.offerDiscrepancy({ patientId: 'p1', confidence: 0.9, coverage_gate: false }).buffered, true);
  assert.equal(mem.offerDiscrepancy({ patientId: 'p2', confidence: 0.9, coverage_gate: true }).buffered, false);
  assert.equal(mem.offerDiscrepancy({ patientId: 'p3', confidence: 0.5, coverage_gate: false }).buffered, false);
  assert.equal(mem.offerDiscrepancy({ patientId: 'p4', confidence: 0.8, coverage_gate: false }).buffered, true);
  assert.equal(mem.bufferSize, 2);
  const peeked = mem.peekBuffer();
  assert.equal(peeked[0].buffer_flag, true);
  assert.equal(peeked[0].coverage_gate, false);
});

test('discrepancy buffer rejects malformed records', () => {
  const mem = createEpisodeMemory();
  assert.equal(mem.offerDiscrepancy(null).buffered, false);
  assert.equal(mem.offerDiscrepancy({ confidence: 'high', coverage_gate: false }).buffered, false);
  assert.equal(mem.offerDiscrepancy({ confidence: 0.9, coverage_gate: 'no' }).buffered, false);
  assert.equal(mem.stats.rejected, 3);
});

test('discrepancy buffer evicts FIFO at capacity', () => {
  const mem = createEpisodeMemory({ bufferCapacity: 2 });
  mem.offerDiscrepancy({ patientId: 'a', confidence: 0.9, coverage_gate: false });
  mem.offerDiscrepancy({ patientId: 'b', confidence: 0.9, coverage_gate: false });
  mem.offerDiscrepancy({ patientId: 'c', confidence: 0.9, coverage_gate: false });
  const peeked = mem.peekBuffer();
  assert.equal(peeked.length, 2);
  assert.equal(peeked[0].patientId, 'b');
  assert.equal(peeked[1].patientId, 'c');
  assert.equal(mem.stats.evicted, 1);
});

test('discrepancy buffer with capacity zero rejects', () => {
  const mem = createEpisodeMemory({ bufferCapacity: 0 });
  const r = mem.offerDiscrepancy({ patientId: 'a', confidence: 0.9, coverage_gate: false });
  assert.equal(r.buffered, false);
  assert.equal(r.reason, 'capacity-zero');
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
  assert.throws(() => apply(null, {}), TypeError);
});

test('apply registers prefixed section and reflects updates', () => {
  const sections = [];
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      section(s) { sections.push(s); },
      context(c) { contexts.push(c); },
    },
    provide(k, v) { provided[k] = v; },
  };
  const svc = apply(fakeCtx, { guidelineChunks: [{ id: 'g1', text: 'monitor blood glucose daily' }], topK: 1 });
  assert.equal(sections.length, 1);
  assert.ok(sections[0].name.startsWith('ctxmem-patwin:'));
  assert.equal(typeof sections[0].text, 'function');
  const before = sections[0].text();
  assert.ok(before.includes('no patient snapshot loaded'));
  svc.summarize(SAMPLE_BUNDLE);
  svc.queryGuidelines('blood glucose');
  const after = sections[0].text();
  assert.ok(after.includes('medication=insulin'));
  assert.ok(after.includes('[g1]'));
  assert.notEqual(before, after);
  assert.ok(provided['ctxmem-patwin:memory']);
  assert.equal(contexts.length, 1);
});

test('empty bundle summary does not overwrite the loaded snapshot', () => {
  const sections = [];
  const fakeCtx = {
    systemPrompt: {
      section(s) { sections.push(s); },
      context() {},
    },
    provide() {},
  };
  const svc = apply(fakeCtx, {});
  const loaded = svc.summarize(SAMPLE_BUNDLE);
  const empty = svc.summarize({ resourceType: 'Bundle', entry: [] });
  assert.equal(empty.text, '');
  assert.equal(svc.state().hasSnapshot, true);
  assert.equal(svc.state().snapshotDigest, loaded.digest);
  assert.ok(sections[0].text().includes('medication=insulin'));
  assert.throws(() => svc.summarize(null), TypeError);
});

// ---------- 真实 DSH Profile 运行时检查 ----------

const MEMORY_SERVICE = 'ctxmem-patwin:memory';

/** 读取已安装实例注册的服务；不在此处再次 apply，也不构造假 ctx。 */
function resolveInstalledService(ctx) {
  if (!ctx || !ctx.reflect || typeof ctx.reflect.get !== 'function') return undefined;
  const names = [MEMORY_SERVICE];
  const props = ctx.reflect.props;
  if (props && typeof props === 'object') {
    for (const key of Object.keys(props)) {
      if (key.includes('ctxmem') && key.endsWith(':memory') && !names.includes(key)) names.push(key);
    }
  }
  for (const name of names) {
    let value;
    try {
      value = ctx.reflect.get(name);
    } catch {
      value = undefined;
    }
    if (value && typeof value.summarize === 'function') return value;
  }
  return undefined;
}

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'real DSH context is required');
  assert.equal(typeof ctx.reflect?.get, 'function', 'real host context must expose ctx.reflect.get');
  assert.ok(ctx.systemPrompt, 'ctx.systemPrompt is required');
  assert.equal(typeof ctx.systemPrompt.section, 'function', 'systemPrompt.section must exist');
  assert.equal(typeof ctx.systemPrompt.context, 'function', 'systemPrompt.context must exist');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'systemPrompt.assemble must exist');

  // 使用 Profile 已安装并挂载的实例；runtimeCheck 不再 apply 第二个实例。
  const svc = resolveInstalledService(ctx);
  assert.ok(
    svc,
    'the installed plugin must provide ' + MEMORY_SERVICE + ' through ctx.provide so the host can read it',
  );
  for (const method of [
    'summarize',
    'queryGuidelines',
    'rememberEpisode',
    'recallEpisode',
    'offerDiscrepancy',
    'drainBuffer',
    'peekBuffer',
    'stats',
    'state',
  ]) {
    assert.equal(typeof svc[method], 'function', 'memory service must expose ' + method + '()');
  }

  const stats = svc.stats();
  assert.equal(typeof stats.guidelineIndexSize, 'number', 'stats().guidelineIndexSize must be a number');
  assert.equal(typeof stats.bufferCapacity, 'number', 'stats().bufferCapacity must be a number');

  const emptyAssembly = await ctx.systemPrompt.assemble({});
  const emptyText = collectText(emptyAssembly);
  assert.ok(emptyText.includes('no patient snapshot loaded'), 'empty state must be visible in the assembled prompt');
  assert.match(emptyText, /Guideline memory/i, 'the guideline memory layer must be assembled into the prompt');
  if (stats.guidelineIndexSize === 0) {
    assert.match(emptyText, /patient context only/i, 'an empty guideline corpus must degrade explicitly');
  }

  // 层 2：同一查询稳定；空索引返回空数组。
  const firstHits = svc.queryGuidelines('discharge medication reconciliation follow up');
  assert.ok(Array.isArray(firstHits), 'queryGuidelines must return an array');
  if (stats.guidelineIndexSize === 0) {
    assert.equal(firstHits.length, 0, 'an empty guideline corpus must yield no snippets');
  } else {
    assert.ok(firstHits.length >= 1 && firstHits.length <= stats.guidelineIndexSize, 'top-k must stay within the index');
    for (const hit of firstHits) {
      assert.equal(typeof hit.id, 'string', 'each snippet must carry a stable chunk id');
      assert.equal(typeof hit.text, 'string', 'each snippet must carry its chunk text');
    }
  }
  const repeatedHits = svc.queryGuidelines('discharge medication reconciliation follow up');
  assert.deepEqual(
    repeatedHits.map((hit) => hit.id),
    firstHits.map((hit) => hit.id),
    'the same query must return the same chunk ids',
  );

  // 层 1：确定性摘要。
  const summary = svc.summarize(SAMPLE_BUNDLE);
  assert.equal(summary.text, svc.summarize({ resourceType: 'Bundle', entry: SAMPLE_BUNDLE.entry.slice().reverse() }).text);
  assert.equal(summary.counts.MedicationRequest, 2);
  assert.equal(summary.counts.Condition, 1);
  assert.ok(summary.text.includes('medication=insulin'), 'medication text must be preserved verbatim');
  assert.ok(summary.text.includes('code=type 2 diabetes'), 'condition text must be preserved verbatim');
  assert.match(summary.digest, /^[0-9a-f]{64}$/);

  const loadedAssembly = await ctx.systemPrompt.assemble({});
  const loadedText = collectText(loadedAssembly);
  assert.ok(loadedText.includes('medication=insulin'), 'the latest snapshot must reach the assembled prompt');
  assert.ok(loadedText.includes(summary.digest), 'the snapshot digest must reach the assembled prompt');
  assert.notEqual(loadedText, emptyText, 'assembling after summarize() must change the prompt');

  // 层 3a：跨 episode 缓存。
  const key = svc.rememberEpisode('runtime-patient', summary.digest, { plan: 'runtime' });
  assert.equal(typeof key, 'string', 'rememberEpisode must return its deterministic key');
  assert.equal(svc.recallEpisode('runtime-patient', summary.digest).hit, true, 'the same pair must hit');
  assert.equal(svc.recallEpisode('runtime-other', summary.digest).hit, false, 'a different patient must miss');
  assert.throws(() => svc.rememberEpisode('', summary.digest, {}), TypeError);

  // 层 3b：差异缓冲阈值与容量。
  svc.drainBuffer();
  const capacity = svc.stats().bufferCapacity;
  assert.ok(Number.isInteger(capacity) && capacity >= 0, 'buffer capacity must be a bounded integer');
  const admitted = svc.offerDiscrepancy({ patientId: 'runtime-ok', confidence: 0.9, coverage_gate: false });
  if (capacity === 0) {
    assert.equal(admitted.buffered, false, 'a zero-capacity buffer must reject records');
    assert.match(String(admitted.reason || ''), /capacity/i);
  } else {
    assert.equal(admitted.buffered, true, 'high confidence with coverage_gate=false must be buffered');
    assert.equal(svc.offerDiscrepancy({ patientId: 'p-low', confidence: 0.5, coverage_gate: false }).buffered, false);
    assert.equal(svc.offerDiscrepancy({ patientId: 'p-gated', confidence: 0.95, coverage_gate: true }).buffered, false);
    assert.equal(svc.offerDiscrepancy({ patientId: 'p-malformed', confidence: 'high', coverage_gate: false }).buffered, false);
    const peeked = svc.peekBuffer();
    assert.equal(peeked.length, 1, 'only the admitted record may remain buffered');
    assert.equal(peeked[0].patientId, 'runtime-ok');
    assert.equal(peeked[0].buffer_flag, true);
    assert.equal(peeked[0].coverage_gate, false);
  }

  // 状态收敛：两次无新观测的组装必须一致。
  const finalState = svc.state();
  assert.equal(finalState.hasSnapshot, true, 'state() must report the loaded snapshot');
  assert.equal(finalState.snapshotDigest, summary.digest);
  assert.deepEqual(finalState.guidelineHits, firstHits.map((hit) => hit.id));
  const stable = collectText(await ctx.systemPrompt.assemble({}));
  const stableAgain = collectText(await ctx.systemPrompt.assemble({}));
  assert.equal(stable, stableAgain, 'assembling twice without new observation must be deterministic');
  assert.ok(stable.includes(summary.digest));
}

function collectText(assembled) {
  const parts = [];
  if (assembled && Array.isArray(assembled.sections)) {
    for (const s of assembled.sections) if (typeof s.text === 'string') parts.push(s.text);
  }
  if (assembled && Array.isArray(assembled.contexts)) {
    for (const c of assembled.contexts) if (typeof c.text === 'string') parts.push(c.text);
  }
  return parts.join('\n');
}
