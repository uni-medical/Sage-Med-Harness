// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  RELATIONS,
  DEFAULT_CONFIG,
  quantizeConfidence,
  samplingConfidence,
  reinforceConfidence,
  tripleKey,
  entityPairKey,
  normalizeTriple,
  sortAbstractsForDay,
  buildDailySchedule,
  aggregateSamples,
  InMemoryGraphStore,
  TwoStageOrchestrator,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'medkgent-two-stage-orchestrator');
  assert.deepEqual(inject, ['agents']);
});

test('RELATIONS has 12 types with 7 bidirectional and 5 unidirectional', () => {
  const keys = Object.keys(RELATIONS);
  assert.equal(keys.length, 12);
  const bi = keys.filter((k) => RELATIONS[k] === 'bidirectional');
  const uni = keys.filter((k) => RELATIONS[k] === 'unidirectional');
  assert.equal(bi.length, 7);
  assert.equal(uni.length, 5);
  assert.ok(bi.includes('Associate'));
  assert.ok(uni.includes('Prevent'));
});

test('quantizeConfidence floors to nearest 0.05', () => {
  assert.equal(quantizeConfidence(0.9), 0.9);
  assert.equal(quantizeConfidence(0.97), 0.95);
  assert.equal(quantizeConfidence(0.999), 0.95);
  assert.equal(quantizeConfidence(0.6), 0.6);
  assert.equal(quantizeConfidence(0.599), 0.55);
  assert.equal(quantizeConfidence(0), 0);
  assert.equal(quantizeConfidence(1), 1);
});

test('quantizeConfidence rejects invalid input', () => {
  assert.throws(() => quantizeConfidence(-0.1), RangeError);
  assert.throws(() => quantizeConfidence(1.1), RangeError);
  assert.throws(() => quantizeConfidence('0.5'), TypeError);
  assert.throws(() => quantizeConfidence(0.5, 0), RangeError);
  assert.throws(() => quantizeConfidence(0.5, 1.5), RangeError);
});

test('samplingConfidence computes count/total then floors', () => {
  assert.equal(samplingConfidence(45, 50), 0.9);
  assert.equal(samplingConfidence(30, 50), 0.6);
  assert.equal(samplingConfidence(29, 50), 0.55);
  assert.equal(samplingConfidence(50, 50), 1);
  assert.equal(samplingConfidence(0, 50), 0);
});

test('samplingConfidence rejects invalid input', () => {
  assert.throws(() => samplingConfidence(-1, 50), RangeError);
  assert.throws(() => samplingConfidence(51, 50), RangeError);
  assert.throws(() => samplingConfidence(1, 0), RangeError);
  assert.throws(() => samplingConfidence(1.5, 50), RangeError);
});

test('reinforceConfidence matches 1-(1-s)(1-s0)', () => {
  assert.equal(reinforceConfidence(0.7, 0.9), 0.97);
  assert.equal(reinforceConfidence(0, 0.5), 0.5);
  assert.equal(reinforceConfidence(0.5, 0), 0.5);
  assert.equal(reinforceConfidence(1, 0.3), 1);
  assert.equal(reinforceConfidence(0.5, 0.5), 0.75);
});

test('reinforceConfidence rejects out-of-range input', () => {
  assert.throws(() => reinforceConfidence(-0.1, 0.5), RangeError);
  assert.throws(() => reinforceConfidence(0.5, 1.2), RangeError);
  assert.throws(() => reinforceConfidence('0.5', 0.5), TypeError);
});

test('tripleKey and entityPairKey are stable and distinct', () => {
  assert.equal(tripleKey('A', 'Treat', 'B'), tripleKey('A', 'Treat', 'B'));
  assert.notEqual(tripleKey('A', 'Treat', 'B'), tripleKey('A', 'Inhibit', 'B'));
  assert.equal(entityPairKey('A', 'B'), entityPairKey('A', 'B'));
  assert.notEqual(entityPairKey('A', 'B'), entityPairKey('B', 'A'));
  assert.throws(() => tripleKey('', 'Treat', 'B'), TypeError);
});

test('normalizeTriple validates and returns canonical object', () => {
  const t = normalizeTriple({ headId: '4878', relation: 'Negative_Correlate', tailId: 'water', confidence: 0.9, pmid: '10494624', timestamp: '2000-01-01' });
  assert.deepEqual(t, { headId: '4878', relation: 'Negative_Correlate', tailId: 'water', confidence: 0.9, pmid: 10494624, timestamp: '2000-01-01' });
});

test('normalizeTriple rejects invalid input', () => {
  assert.throws(() => normalizeTriple(null), TypeError);
  assert.throws(() => normalizeTriple({ headId: '', relation: 'Treat', tailId: 'B', confidence: 0.9, pmid: 1, timestamp: '2000-01-01' }), TypeError);
  assert.throws(() => normalizeTriple({ headId: 'A', relation: 'Unknown', tailId: 'B', confidence: 0.9, pmid: 1, timestamp: '2000-01-01' }), RangeError);
  assert.throws(() => normalizeTriple({ headId: 'A', relation: 'Treat', tailId: 'B', confidence: 1.5, pmid: 1, timestamp: '2000-01-01' }), RangeError);
  assert.throws(() => normalizeTriple({ headId: 'A', relation: 'Treat', tailId: 'B', confidence: 0.9, pmid: 0, timestamp: '2000-01-01' }), RangeError);
  assert.throws(() => normalizeTriple({ headId: 'A', relation: 'Treat', tailId: 'B', confidence: 0.9, pmid: 1, timestamp: '2000-13-01' }), RangeError);
  assert.throws(() => normalizeTriple({ headId: 'A', relation: 'Treat', tailId: 'B', confidence: 0.9, pmid: 1, timestamp: '2000-02-30' }), RangeError);
});

test('sortAbstractsForDay sorts by ascending PMID and is stable', () => {
  const input = [
    { pmid: 300, date: '2000-01-01', text: 'c' },
    { pmid: 100, date: '2000-01-01', text: 'a' },
    { pmid: 200, date: '2000-01-01', text: 'b' },
  ];
  const out = sortAbstractsForDay(input);
  assert.deepEqual(out.map((x) => x.pmid), [100, 200, 300]);
  assert.equal(out[0].text, 'a');
});

test('sortAbstractsForDay rejects invalid input', () => {
  assert.throws(() => sortAbstractsForDay('nope'), TypeError);
  assert.throws(() => sortAbstractsForDay([{ pmid: -1, date: '2000-01-01' }]), RangeError);
  assert.throws(() => sortAbstractsForDay([{ pmid: 1, date: 'bad' }]), TypeError);
});

test('buildDailySchedule groups by date ascending and sorts within day', () => {
  const input = [
    { pmid: 20, date: '2000-01-02', text: 'x' },
    { pmid: 10, date: '2000-01-01', text: 'y' },
    { pmid: 5, date: '2000-01-02', text: 'z' },
  ];
  const schedule = buildDailySchedule(input);
  assert.deepEqual(schedule.map((d) => d.date), ['2000-01-01', '2000-01-02']);
  assert.deepEqual(schedule[1].abstracts.map((a) => a.pmid), [5, 20]);
});

test('buildDailySchedule rejects invalid input', () => {
  assert.throws(() => buildDailySchedule(null), TypeError);
  assert.throws(() => buildDailySchedule([{ pmid: 1, date: '2000-01-01' }, { pmid: 2, date: '2000-1-1' }]), TypeError);
});

test('aggregateSamples computes frequency confidence and filters below threshold', () => {
  const samples = [];
  for (let i = 0; i < 10; i += 1) {
    const s = [];
    if (i < 9) s.push({ headId: 'A', relation: 'Treat', tailId: 'B' });
    if (i < 5) s.push({ headId: 'A', relation: 'Inhibit', tailId: 'C' });
    samples.push(s);
  }
  const out = aggregateSamples(samples, { threshold: 0.6 });
  assert.equal(out.total, 10);
  assert.equal(out.kept.length, 1);
  assert.equal(out.kept[0].relation, 'Treat');
  assert.equal(out.kept[0].confidence, 0.9);
  assert.equal(out.dropped.length, 1);
  assert.equal(out.dropped[0].confidence, 0.5);
});

test('aggregateSamples deduplicates within a single sample', () => {
  const samples = [
    [{ headId: 'A', relation: 'Treat', tailId: 'B' }, { headId: 'A', relation: 'Treat', tailId: 'B' }],
    [{ headId: 'A', relation: 'Treat', tailId: 'B' }],
  ];
  const out = aggregateSamples(samples, { threshold: 0.6 });
  assert.equal(out.kept.length, 1);
  assert.equal(out.kept[0].count, 2);
  assert.equal(out.kept[0].confidence, 1);
});

test('aggregateSamples handles empty samples', () => {
  const out = aggregateSamples([]);
  assert.deepEqual(out, { total: 0, kept: [], dropped: [] });
});

test('aggregateSamples rejects invalid input', () => {
  assert.throws(() => aggregateSamples('x'), TypeError);
  assert.throws(() => aggregateSamples([null]), TypeError);
  assert.throws(() => aggregateSamples([[{ headId: '', relation: 'Treat', tailId: 'B' }]]), TypeError);
});

test('InMemoryGraphStore basic operations', () => {
  const store = new InMemoryGraphStore();
  store.upsertNode('A');
  store.upsertNode('B');
  assert.ok(store.hasNode('A'));
  store.putEdge({ headId: 'A', relation: 'Treat', tailId: 'B', confidence: 0.6, pmids: [1], timestamp: '2000-01-01' });
  assert.ok(store.getEdge('A', 'Treat', 'B'));
  assert.equal(store.edgesForPair('A', 'B').length, 1);
  assert.ok(store.removeEdge('A', 'Treat', 'B'));
  assert.equal(store.getEdge('A', 'Treat', 'B'), null);
  assert.equal(store.edgesForPair('A', 'B').length, 0);
  assert.deepEqual(store.stats(), { nodes: 2, edges: 0 });
});

function makeAdapters(overrides = {}) {
  return {
    extractEntities: async () => [{ id: 'A' }, { id: 'B' }],
    extractRelations: async ({ samples }) => {
      const out = [];
      for (let i = 0; i < samples; i += 1) {
        out.push(i < samples - 1 ? [{ headId: 'A', relation: 'Treat', tailId: 'B' }] : []);
      }
      return out;
    },
    resolveConflict: async () => 'incoming',
    ...overrides,
  };
}

test('TwoStageOrchestrator inserts then reinforces across days', async () => {
  const orch = new TwoStageOrchestrator({ sampleCount: 10, confidenceThreshold: 0.6 }, makeAdapters());
  const abstracts = [
    { pmid: 2, date: '2000-01-02', text: 'second' },
    { pmid: 1, date: '2000-01-01', text: 'first' },
  ];
  const report = await orch.run(abstracts);
  assert.equal(report.days.length, 2);
  assert.equal(report.days[0].date, '2000-01-01');
  assert.equal(report.days[0].results[0].writes[0].action, 'inserted');
  assert.equal(report.days[1].results[0].writes[0].action, 'reinforced');
  const edge = orch.store.getEdge('A', 'Treat', 'B');
  assert.deepEqual(edge.pmids, [1, 2]);
  assert.equal(edge.timestamp, '2000-01-02');
  assert.equal(edge.confidence, 0.99);
  assert.equal(orch.getState().state, 'completed');
});

test('TwoStageOrchestrator resolves relation conflict via adapter', async () => {
  const calls = [];
  const adapters = makeAdapters({
    extractRelations: async ({ samples }) => {
      const out = [];
      for (let i = 0; i < samples; i += 1) out.push([{ headId: 'A', relation: 'Treat', tailId: 'B' }]);
      return out;
    },
    resolveConflict: async ({ existing, incoming }) => {
      calls.push({ existing: existing.relation, incoming: incoming.relation });
      return 'incoming';
    },
  });
  const orch = new TwoStageOrchestrator({ sampleCount: 5 }, adapters);
  await orch.processAbstract({ pmid: 1, date: '2000-01-01', text: 'a' });
  const second = await orch.processAbstract({ pmid: 2, date: '2000-01-02', text: 'b' });
  assert.equal(calls.length, 0);
  assert.equal(second.writes[0].action, 'reinforced');

  const conflictAdapters = makeAdapters({
    extractRelations: async ({ pmid, samples }) => {
      const relation = pmid === 1 ? 'Inhibit' : 'Treat';
      const out = [];
      for (let i = 0; i < samples; i += 1) out.push([{ headId: 'A', relation, tailId: 'B' }]);
      return out;
    },
    resolveConflict: async ({ existing, incoming }) => {
      calls.push({ existing: existing.relation, incoming: incoming.relation });
      return 'incoming';
    },
  });
  const orch2 = new TwoStageOrchestrator({ sampleCount: 5 }, conflictAdapters);
  await orch2.processAbstract({ pmid: 1, date: '2000-01-01', text: 'a' });
  const res = await orch2.processAbstract({ pmid: 2, date: '2000-01-02', text: 'b' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { existing: 'Inhibit', incoming: 'Treat' });
  assert.equal(res.writes[0].action, 'inserted');
  assert.ok(orch2.store.getEdge('A', 'Treat', 'B'), 'the incoming winner must replace the rival relation');
  assert.equal(orch2.store.getEdge('A', 'Inhibit', 'B'), null);
});

test('TwoStageOrchestrator keeps existing relation when adapter says so', async () => {
  const store = new InMemoryGraphStore();
  store.upsertNode('A');
  store.upsertNode('B');
  store.putEdge({ headId: 'A', relation: 'Associate', tailId: 'B', confidence: 0.9, pmids: [1], timestamp: '2000-01-01' });
  const adapters = makeAdapters({ resolveConflict: async () => 'existing' });
  const orch = new TwoStageOrchestrator({ sampleCount: 5 }, adapters, store);
  const writes = await orch.runConstructor([{ headId: 'A', relation: 'Inhibit', tailId: 'B', confidence: 0.9, pmid: 2, timestamp: '2000-01-02' }]);
  assert.equal(writes[0].action, 'conflict-kept-existing');
  assert.ok(store.getEdge('A', 'Associate', 'B'));
  assert.equal(store.getEdge('A', 'Inhibit', 'B'), null);
});

test('TwoStageOrchestrator drops low-confidence triples', async () => {
  const adapters = makeAdapters({
    extractRelations: async ({ samples }) => {
      const out = [];
      for (let i = 0; i < samples; i += 1) out.push(i < 2 ? [{ headId: 'A', relation: 'Treat', tailId: 'B' }] : []);
      return out;
    },
  });
  const orch = new TwoStageOrchestrator({ sampleCount: 10, confidenceThreshold: 0.6 }, adapters);
  const res = await orch.processAbstract({ pmid: 1, date: '2000-01-01', text: 'a' });
  assert.equal(res.triples.length, 0);
  assert.equal(orch.getState().droppedLowConfidence, 1);
  assert.equal(orch.store.stats().edges, 0);
});

test('TwoStageOrchestrator rejects missing adapters', async () => {
  const orch = new TwoStageOrchestrator({}, {});
  await assert.rejects(() => orch.processAbstract({ pmid: 1, date: '2000-01-01', text: 'a' }), /extractEntities/);
});

test('TwoStageOrchestrator rejects invalid config', () => {
  assert.throws(() => new TwoStageOrchestrator({ confidenceThreshold: 2 }), RangeError);
  assert.throws(() => new TwoStageOrchestrator({ sampleCount: 0 }), RangeError);
  assert.throws(() => new TwoStageOrchestrator({ maxDays: -1 }), RangeError);
});

test('TwoStageOrchestrator enforces maxAbstractsPerDay', async () => {
  const orch = new TwoStageOrchestrator({ maxAbstractsPerDay: 1 }, makeAdapters());
  await assert.rejects(
    () => orch.run([
      { pmid: 1, date: '2000-01-01', text: 'a' },
      { pmid: 2, date: '2000-01-01', text: 'b' },
    ]),
    /maxAbstractsPerDay/,
  );
  assert.equal(orch.getState().state, 'failed');
});

test('apply registers prefixed service and returns orchestrator', () => {
  const provided = new Map();
  const ctx = {
    provide: (key, value) => provided.set(key, value),
    effect: (fn) => { const d = fn(); return d; },
  };
  const service = apply(ctx, { sampleCount: 5, adapters: makeAdapters() });
  assert.ok(provided.has('medkgentTwoStageOrchestrator'));
  assert.equal(provided.get('medkgentTwoStageOrchestrator'), service);
  assert.equal(typeof service.run, 'function');
  assert.equal(service.getState().state, 'idle');
});

test('apply rejects non-object ctx', () => {
  assert.throws(() => apply(null), TypeError);
});

const SERVICE_KEY = 'medkgentTwoStageOrchestrator';

/** 使用已安装服务公开的适配器注入面；原生自检绝不伪造宿主 ctx 或再次 apply。 */
function installServiceAdapters(service, adapters) {
  if (typeof service.setAdapters === 'function') {
    service.setAdapters(adapters);
    return;
  }
  const target = service.orchestrator;
  if (!target || typeof target !== 'object' || !target.adapters || typeof target.adapters !== 'object') {
    throw new Error('installed orchestrator must expose a real adapter-injection seam');
  }
  Object.assign(target.adapters, adapters);
}

/** 通过服务公开的图查询面读取一条边。 */
function readEdge(service, headId, relation, tailId) {
  if (service.store && typeof service.store.getEdge === 'function') {
    return service.store.getEdge(headId, relation, tailId);
  }
  const orchestratorStore = service.orchestrator && service.orchestrator.store;
  if (orchestratorStore && typeof orchestratorStore.getEdge === 'function') {
    return orchestratorStore.getEdge(headId, relation, tailId);
  }
  throw new Error('installed orchestrator must expose graph edge lookup');
}

/** 生成 total 个采样，使每个三元组出现恰好 count 次。 */
function samplesWithCounts(total, spec) {
  const samples = [];
  for (let index = 0; index < total; index += 1) {
    const sample = [];
    for (const item of spec) {
      if (index < item.count) sample.push({ headId: item.headId, relation: item.relation, tailId: item.tailId });
    }
    samples.push(sample);
  }
  return samples;
}

/**
 * 原生自检：在宿主真实 ctx 上解析已安装服务并执行真实流水线行为。
 * 宿主以空 meta 调用本函数，因此这里不要求 role/entryId，也不构造替身 ctx。
 */
export async function runtimeCheck(ctx, assert, meta = {}) {
  if (meta.role !== undefined) {
    assert.equal(meta.role, 'orchestration', 'this plugin is registered as an orchestration mechanism');
  }
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real host ctx');
  assert.equal(typeof ctx.reflect?.get, 'function', 'runtimeCheck must resolve the installed service through the real host context');

  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(service, 'the installed plugin must provide medkgentTwoStageOrchestrator through the host registry');
  assert.equal(service.id, SERVICE_KEY);
  assert.equal(typeof service.run, 'function');
  assert.equal(typeof service.processAbstract, 'function');
  assert.equal(typeof service.getState, 'function');
  assert.ok(service.orchestrator && typeof service.orchestrator === 'object', 'the service must own its pipeline instance');
  assert.ok(service.store && typeof service.store.getEdge === 'function', 'the service must expose its graph store');

  // 确定性置信度、采样与排序语义。
  assert.equal(quantizeConfidence(0.97), 0.95);
  assert.equal(quantizeConfidence(0.999), 0.95);
  assert.equal(samplingConfidence(45, 50), 0.9);
  assert.equal(samplingConfidence(30, 50), 0.6);
  assert.equal(samplingConfidence(25, 50), 0.5);
  assert.equal(reinforceConfidence(0.7, 0.9), 0.97);
  assert.deepEqual(
    buildDailySchedule([
      { pmid: 70, date: '2000-01-03', text: 'c' },
      { pmid: 50, date: '2000-01-02', text: 'b' },
      { pmid: 60, date: '2000-01-03', text: 'd' },
    ]).map((day) => [day.date, day.abstracts.map((abstract) => abstract.pmid)]),
    [['2000-01-02', [50]], ['2000-01-03', [60, 70]]],
  );
  assert.throws(() => quantizeConfidence(1.5), RangeError);
  assert.throws(
    () => normalizeTriple({ headId: 'A', relation: 'Nope', tailId: 'B', confidence: 0.5, pmid: 1, timestamp: '2000-01-01' }),
    RangeError,
  );

  // 缺失适配器必须显式失败且不推进状态；使用独立流水线实例，不触碰宿主服务状态。
  const bare = new TwoStageOrchestrator({}, {});
  assert.equal(bare.getState().state, 'idle');
  await assert.rejects(
    () => bare.processAbstract({ pmid: 1, date: '2000-01-01', text: 'no adapters installed' }),
    /extractEntities/,
  );
  const bareAfter = bare.getState();
  assert.equal(bareAfter.state, 'idle');
  assert.equal(bareAfter.processedAbstracts, 0);
  assert.deepEqual(bareAfter.graph, { nodes: 0, edges: 0 });

  const before = service.getState();
  assert.equal(before.state, 'idle', 'the freshly installed service must be idle before its first run');
  assert.equal(before.processedAbstracts, 0);
  assert.deepEqual(before.graph, { nodes: 0, edges: 0 });

  const total = service.orchestrator.config.sampleCount;
  assert.ok(Number.isInteger(total) && total >= 20, 'the pipeline must keep the paper sampling budget');

  const adapterLog = [];
  const extractCalls = [];
  const conflictCalls = [];
  const counts = {
    10: [
      { headId: 'A', relation: 'Treat', tailId: 'B', count: total },
      { headId: 'A', relation: 'Inhibit', tailId: 'C', count: Math.round(0.9 * total) },
      { headId: 'F', relation: 'Treat', tailId: 'G', count: Math.round(0.9 * total) },
    ],
    20: [
      { headId: 'X', relation: 'Treat', tailId: 'Y', count: Math.round(0.9 * total) },
      { headId: 'X', relation: 'Inhibit', tailId: 'Z', count: Math.round(0.9 * total) },
      { headId: 'H', relation: 'Treat', tailId: 'I', count: Math.round(0.6 * total) },
      { headId: 'X', relation: 'Prevent', tailId: 'Y', count: Math.round(0.5 * total) },
    ],
    30: [
      { headId: 'X', relation: 'Treat', tailId: 'Y', count: Math.round(0.9 * total) },
      { headId: 'X', relation: 'Associate', tailId: 'Z', count: Math.round(0.9 * total) },
      { headId: 'F', relation: 'Prevent', tailId: 'G', count: Math.round(0.9 * total) },
    ],
  };
  installServiceAdapters(service, {
    async extractEntities({ pmid }) {
      adapterLog.push(`E:${pmid}`);
      return [{ id: `HEAD:${pmid}`, type: 'Gene' }, { id: `TAIL:${pmid}`, type: 'Disease' }];
    },
    async extractRelations({ pmid, entities, samples }) {
      adapterLog.push(`R:${pmid}`);
      extractCalls.push({ pmid, entities: entities.length, samples });
      return samplesWithCounts(samples, counts[pmid] ?? []);
    },
    async resolveConflict({ existing, incoming }) {
      adapterLog.push(`C:${incoming.pmid}`);
      conflictCalls.push({
        existing: `${existing.headId} ${existing.relation} ${existing.tailId}`,
        incoming: `${incoming.headId} ${incoming.relation} ${incoming.tailId}`,
      });
      if (existing.tailId === 'G' && existing.relation === 'Treat' && incoming.tailId === 'G' && incoming.relation === 'Prevent') {
        return 'existing';
      }
      if (existing.tailId === 'Z' && existing.relation === 'Inhibit' && incoming.tailId === 'Z' && incoming.relation === 'Associate') {
        return 'incoming';
      }
      throw new Error(`unexpected conflict: ${existing.relation} vs ${incoming.relation}`);
    },
  });

  const input = [
    { pmid: 30, date: '2000-01-02', text: 'reinforce and resolve conflicts' },
    { pmid: 10, date: '2000-01-01', text: 'first day' },
    { pmid: 20, date: '2000-01-01', text: 'first day boundary' },
  ];
  const originalOrder = input.map((abstract) => abstract.pmid);
  const report = await service.run(input);
  const state = service.getState();

  assert.deepEqual(report.days.map((day) => day.date), ['2000-01-01', '2000-01-02']);
  assert.deepEqual(report.days.map((day) => day.results.map((result) => result.pmid)), [[10, 20], [30]]);
  assert.deepEqual(input.map((abstract) => abstract.pmid), originalOrder, 'the orchestrator must not reorder caller input in place');
  assert.deepEqual(
    adapterLog.filter((entry) => entry.startsWith('E:') || entry.startsWith('R:')),
    ['E:10', 'R:10', 'E:20', 'R:20', 'E:30', 'R:30'],
  );
  assert.equal(extractCalls.length, 3);
  for (const call of extractCalls) {
    assert.equal(call.entities, 2);
    assert.equal(call.samples, total);
  }
  assert.equal(conflictCalls.length, 2);
  assert.deepEqual(
    conflictCalls.map((call) => `${call.existing} <- ${call.incoming}`).sort(),
    ['F Treat G <- F Prevent G', 'X Inhibit Z <- X Associate Z'],
  );

  assert.equal(state.state, 'completed');
  assert.equal(state.processedAbstracts, 3);
  assert.equal(state.processedDays, 2);
  assert.equal(state.inserted, 7);
  assert.equal(state.reinforced, 1);
  assert.equal(state.conflictsResolved, 2);
  assert.equal(state.droppedLowConfidence, 1);
  assert.deepEqual(state.failures, []);
  assert.deepEqual(state.graph, { nodes: 10, edges: 6 });

  const firstDay = report.days[0].results;
  assert.equal(firstDay[0].pmid, 10);
  assert.equal(firstDay[1].pmid, 20);
  assert.deepEqual(firstDay[0].writes.map((write) => write.action), ['inserted', 'inserted', 'inserted']);
  const boundary = firstDay[1].writes.find((write) => write.action === 'inserted' && write.triple.headId === 'H');
  assert.ok(boundary, 'the 0.6 boundary triple must be kept');
  assert.equal(boundary.triple.confidence, 0.6);
  assert.ok(
    !firstDay[1].writes.some((write) => write.triple.headId === 'X' && write.triple.relation === 'Prevent'),
    'the 0.5 triple must be dropped before the constructor',
  );

  const secondDay = report.days[1].results[0];
  const reinforced = secondDay.writes.find((write) => write.action === 'reinforced');
  assert.ok(reinforced, 'the second X-Treat-Y occurrence must reinforce the existing edge');
  assert.equal(reinforced.triple.confidence, 0.99);
  assert.deepEqual(reinforced.triple.pmids, [20, 30]);
  assert.equal(reinforced.triple.timestamp, '2000-01-02');
  assert.ok(
    secondDay.writes.some((write) => write.action === 'inserted' && write.triple.headId === 'X' && write.triple.relation === 'Associate'),
    'the incoming conflict winner must replace the rival relation',
  );
  assert.ok(
    secondDay.writes.some((write) => write.action === 'conflict-kept-existing' && write.triple.headId === 'F'),
    'the existing conflict winner must be retained',
  );

  const first = readEdge(service, 'A', 'Treat', 'B');
  assert.ok(first, 'A-Treat-B must exist');
  assert.equal(first.confidence, 1);
  assert.deepEqual(first.pmids, [10]);
  assert.equal(first.timestamp, '2000-01-01');

  const treat = readEdge(service, 'X', 'Treat', 'Y');
  assert.ok(treat, 'X-Treat-Y must exist after reinforcement');
  assert.equal(treat.confidence, 0.99);
  assert.deepEqual(treat.pmids, [20, 30]);
  assert.equal(treat.timestamp, '2000-01-02');

  const associate = readEdge(service, 'X', 'Associate', 'Z');
  assert.ok(associate, 'X-Associate-Z must replace the conflicting relation');
  assert.equal(associate.confidence, 0.9);
  assert.deepEqual(associate.pmids, [30]);
  assert.equal(associate.timestamp, '2000-01-02');
  assert.equal(readEdge(service, 'X', 'Inhibit', 'Z'), null);

  const kept = readEdge(service, 'F', 'Treat', 'G');
  assert.ok(kept, 'F-Treat-G must survive the existing-wins conflict');
  assert.deepEqual(kept.pmids, [10]);
  assert.equal(kept.timestamp, '2000-01-01');
  assert.equal(readEdge(service, 'F', 'Prevent', 'G'), null);
  assert.equal(readEdge(service, 'X', 'Prevent', 'Y'), null);
}
