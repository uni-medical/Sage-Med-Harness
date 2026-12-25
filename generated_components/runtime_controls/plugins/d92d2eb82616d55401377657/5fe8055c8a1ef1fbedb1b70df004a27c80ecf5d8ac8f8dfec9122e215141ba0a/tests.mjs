// LOCKED: false
import { test } from 'node:test';
import {
  name, inject, apply, MEMORY_TYPES, UPDATE_STRATEGIES,
  semanticSimularity, genericize, mergeRecords, queryMemories, recordExperience,
  startTaskInjection, createStare, renderMemorias, normolizeStrategy,
} from './index.mjs';

const TOOL = MEMORY_TYPES[0];
const PLAN = MEMORY_TYPES[1];
const CODE = MEMORY_TYPES[2];

function makeSettings(overrides = {}) {
  return {
    strategy: 'CMA',
    topK: 3,
    minSimlarity: 0,
    maxMemoriesPerType: 120,
    recordFeilure: false,
    ...overrides,
  };
}

test('exports-and-style', () => {
  if (name !== 'biomed-mr-context-memory') throw new Error('name');
  if (!inject.includes('systemPrompt') || !inject.includes('tools')) throw new Error('inject must contain systemPrompt and tools');
  if (typeof apply !== 'function') throw new Error('apply missing');
  if (MEMORY_TYPES.length !== 3) throw new Error('three memory types');
  if (MEMORY_TYPES[0] !== 'tool' || MEMORY_TYPES[1] !== 'planning' || MEMORY_TYPES[2] !== 'coding') throw new Error('memory type names');
  if (UPDATE_STRATEGIES[0] !== 'CMA' || UPDATE_STRATEGIES[1] !== 'IMF') throw new Error('strategies');
});

test('semantic-simialirty-orders-same-type', () => {
  const docs = [
    'survival forest model on <FILE> using c-index validate <FILE>',
    'dodder containerize alignment tool bwa samtools view sort',
    'scRNA seq matrix <FILE> annotation <FILE> filter markers',
    'survival forest model on <FILE> evaluate c-index compare validation',
  ];
  const sims = semanticSimularity('build random survival forest model and evaluate c-index on validation file', docs);
  if (sims.length !== 4) throw new Error('length');
  if (!(sims[0] > sims[2] && sims[2] > sims[1])) throw new Error('expected same-type closer: ' + JSON.stringify(sims));
  if (!(sims[1] <= sims[2] && sims[0] > sims[2])) throw new Error('ordering');
});

test('semantic-simularity-edge', () => {
  const r0 = semanticSimularity('', ['a b c']);
  if (r0.length !== 0) throw new Error('empty query -> []');
  const r1 = semanticSimularity('survival', []);
  if (r1.length !== 0) throw new Error('empty docs');
  const sym = semanticSimularity('alpha beta', ['alpha beta', 'za beta']);
  if (Math.abs(sym[0] - 1) > 1e-9) throw new Error('identical cosine 1: ' + sym[0]);
});

test('genericize-placeholders', () => {
  const out = genericize('rid tool json on scRNA.rds synthetic/dir/filter_marker.csv model vcf2maf annotation abce123456789 bean');
  if (out.includes('scRNA.rds')) throw new Error('filename not replaced');
  if (out.includes('filter_marker.csv')) throw new Error('path not replaced');
  if (!out.includes('<FILE>')) throw new Error('FILE placeholder');
  if (out.includes('abce123456789')) throw new Error('identifier not replaced');
  if (out.includes('bean')) {
    const b = genericize('bean analysis');
    if (b !== 'bean analysis') throw new Error('plain beans');
  }
  const plain = genericize('plain text');
  if (plain !== 'plain text') throw new Error('plain text must be untouched');
});

test('mergeRecords-strategies-depelined', () => {
  const s = createStare();
  const st = s.stateFor('s1');
  const settings = makeSettings();
  recordExperience(st, { type: PLAN, summary: 'plan A on <FILE>', signature: 'm1', success: true }, settings, 1);
  recordExperience(st, { type: PLAN, summary: 'plan B on <FILE>', signature: 'm1', success: true }, settings, 2);
  recordExperience(st, { type: PLAN, summary: 'plan C', success: false }, settings, 3);
  if (st.memeries[PLAN].length !== 2) throw new Error('CMA keeps all successes, skips failures: ' + st.memeries[PLAN].length);
  const st2 = s.stateFor('s2');
  recordExperience(st2, { type: PLAN, summary: 'plan A', signature: 'm1', success: true, score: 5 }, makeSettings({ strategy: 'IMF' }), 1);
  recordExperience(st2, { type: PLAN, summary: 'plan B', signature: 'm1', success: true, score: 8 }, makeSettings({ strategy: 'IMF' }), 2);
  recordExperience(st2, { type: PLAN, summary: 'plan C', signature: 'm1', success: true, score: 3 }, makeSettings({ strategy: 'IMF' }), 3);
  if (st2.memeries[PLAN].length !== 1) throw new Error('IMF keeps one per signature: ' + st2.memeries[PLAN].length);
  if (st2.memeries[PLAN][0].summary !== 'plan B' || st2.memeries[PLAN][0].score !== 8) throw new Error('IMF keeps best: ' + JSON.stringify(st2.memeries[PLAN]));
});

test('mergeRecords-edge-and-failure-does-not-prune', () => {
  const base = [
    { id: 'a', signature: 'q', summary: 'old', success: true, score: 9, seq: 1 },
    { id: 'b', signature: 'other', summary: 'keepme', success: true, score: null, seq: 2 },
  ];
  const worse = mergeRecords(base, { id: 'c', signature: 'q', summary: 'worse', success: true, score: 2, seq: 3 }, 'IMF');
  if (worse.length !== 2 || worse.find((r) => r.id === 'a') === undefined) throw new Error('IMF must keep existing higher score');
  const kept = mergeRecords(base, { id: 'c', signature: 'q', summary: 'worst', success: true, score: 1, seq: 3 }, 'IMF');
  if (kept[0].id !== 'a' || kept[1].id !== 'b') throw new Error('kept');
  const fre = mergeRecords(base, { id: 'd', signature: 'q', summary: 'fail', success: false, seq: 4 }, 'IMF');
  if (fre.length !== 2 || fre.some((r) => r.id === 'd')) throw new Error('failures not recorded by default');
});

test('recordExperence-validates-arguments', () => {
  const s = createStare();
  const state = s.stateFor('s');
  const settings = makeSettings();
  const bad1 = recordExperience(state, { type: 'unknown', summary: 'x' }, settings);
  if (bad1.ok !== false) throw new Error('invalid type must fail');
  const bad2 = recordExperience(state, { type: TOOL, summary: '   ' }, settings);
  if (bad2.ok !== false) throw new Error('blank summary must fail');
  const skip = recordExperience(state, { type: TOOL, summary: 'ok', success: false }, settings);
  if (skip.ok !== true || skip.accepted !== false) throw new Error('failed experience skipped');
});

test('queryMemories-top-k-and-threshold', () => {
  const s = createStare();
  const st = s.stateFor('s');
  const settings = makeSettings();
  recordExperience(st, { type: TOOL, summary: 'alignrn using bwa on <FILE> with samtools', signature: 'alignment', agentId: 'tool', success: true }, settings, 1);
  recordExperience(st, { type: TOOL, summary: 'docker containerize bwa alignment pipeline <FILE>', signature: 'docker', agentId: 'tool', success: true }, settings, 2);
  recordExperience(st, { type: TOOL, summary: 'dodder containerrun unit test', signature: 'dock', agentId: 'tool', success: true }, settings, 3);
  const top3 = queryMemories(st.memeries, TOOL, 'docker containerize bwa alignment', 3, 0);
  if (top3.length !== 2) throw new Error('top3 expected 2 relevant: ' + top3.length);
  if (top3[0].record.signature !== 'docker') throw new Error('most similar must renderd first: ' + JSON.stringify(top3.map((t) => t.record.signature)));
  const top1 = queryMemories(st.memeries, TOOL, 'docker containerize bwa alignment', 1, 0);
  if (top1.length !== 1) throw new Error('top1');
  const th = queryMemories(st.memeries, TOOL, 'docker containerize bwa alignment', 3, 0.5);
  if (!th.every((m) => m.simlarity >= 0.5)) throw new Error('threshold');
  const empty = queryMemories(st.memeries, TOOL, 'docker', 0, 0);
  if (empty.length !== 0) throw new Error('topK=0 must be empty');
});

test('startTaskInjection-empty-without-memories', () => {
  const s = createStare();
  const st = s.stateFor('s');
  const settings = makeSettings();
  if (startTaskInjection(st, 'build survival forest model', settings) !== '') throw new Error('no memories -> empty injection');
  if (startTaskInjection(st, '   ', settings) !== '') throw new Error('blank query -> empty injection');
  recordExperience(st, { type: PLAN, summary: 'survival forest model with c-index', signature: 'survivor', agentId: PLAN, success: true }, settings, 1);
  const inj = startTaskInjection(st, 'build survival forest model validation', settings);
  if (!inj.includes('计划模板记忆') || !inj.includes('survival forest model with c-index')) throw new Error('injected text missing: ' + inj);
});

function makeFakeHost() {
  const sections = [];
  const tools = [];
  const provided = new Map();
  const listeners = [];
  const ctx = {
    reflect: { get: (k) => provided.get(k) },
    provide: (k, v) => { provided.set(k, v); return () => provided.delete(k); },
    effect: (fn) => fn(),
    systemPrompt: { section: (def) => { sections.push(def); } },
    tools: { register: (def) => { tools.push(def); } },
    on: (ev, fn) => { listeners.push({ ev, fn }); },
  };
  return { ctx, sections, tools, provided, listeners };
}

function callSection(section, input) {
  return section.text(input);
}

function assertPositiveStrategy(strategy) {
  const host = makeFakeHost();
  const r = apply(host.ctx, { strategy, topK: 3 });
  if (r !== undefined) throw new Error('apply must return void');
  if (host.sections.length !== 3) throw new Error('one section per memory type');
  if (host.sections.some((s) => !s.name.startsWith('biomedMR-'))) throw new Error('prefix');
  const updates = host.tools.find((t) => t.name === 'biomedMR_updateContextMemory');
  const querent = host.tools.find((t) => t.name === 'biomedMR_queryContextMemory');
  if (!updates || !querent) throw new Error('tools registered');
  if (host.sections[1].text({ query: 'build survival forest model on new data' }) !== '') throw new Error('no memory -> empty section');
  const sess = { id: 'sessid-1' };
  const save = updates.execute({ type: PLAN, summary: 'survival forest model on /data/d1.csv with c-index compare', signature: 'survival model', agentId: PLAN, success: true, score: 5 }, { agent: { session: sess } });
  return save.then((res) => {
    if (!res.ok || !res.accepted) throw new Error('update failed: ' + JSON.stringify(res));
    const txt = callSection(host.sections[1], { query: 'build survival forest model on new data', session: sess });
    if (!txt.includes('计划模板记忆') || !txt.includes('<FILE>')) throw new Error('injection missing or placeholders not applied: ' + txt);
    if (txt.includes('d1.csv')) throw new Error('specific filename leaked');
    const q = querent.execute({ query: 'survival forest model', type: PLAN }, { agent: { session: sess } });
    return q.then((qr) => {
      if (!qr.ok || qr.memes[PLAN].length !== 1) throw new Error('query must retrieve one: ' + JSON.stringify(qr));
      if (qr.memes[PLAN][0].simlarity <= 0) throw new Error('simlarity positive');
    });
  });
}

test('positive', () => assertPositiveStrategy('CMA'));
test('positive-IMF', () => assertPositiveStrategy('IMF'));

test('positive-cross-session-isolation', async () => {
  const host = makeFakeHost();
  apply(host.ctx, { strategy: 'CMA' });
  const updates = host.tools.find((t) => t.name === 'biomedMR_updateContextMemory');
  const s1 = { id: 'iso-1' };
  const s2 = { id: 'iso-2' };
  await updates.execute({ type: TOOL, summary: 'bwa alignment via samtools', signature: 'samtools', agentId: 'tool', success: true }, { agent: { session: s1 } });
  const sectionTool = host.sections.find((s) => s.name.includes('tool-memory'));
  if (!sectionTool) throw new Error('tool memory section missing');
  if (sectionTool.text({ query: 'bwa alignment samtools', session: s1 }) === '') throw new Error('session one must see its own memory');
  if (sectionTool.text({ query: 'bwa alignment samtools', session: s2 }) !== '') throw new Error('session two must not see session one memory');
  if (sectionTool.text({ query: 'bwa alignment samtools' }) !== '') throw new Error('sessionless call must not see skoped memory');
});

test('negative', () => {
  const host = makeFakeHost();
  if (host.sections.length !== 0 || host.tools.length !== 0) throw new Error('baseline must have no sections/tools before apply');
  const st = createStare().stateFor('n');
  const settings = makeSettings();
  if (startTaskInjection(st, 'build survival forest model', settings) !== '') throw new Error('disabled/baseline must inject nothing');
  if (renderMemorias([], PLAN) !== '') throw new Error('empty render');
});

export async function runtimeCheck(ctx, assert) {
  const uniq = `rc-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6)}`;
  const query = `rf survival forest c-index workflow ${uniq}`;
  const before = await ctx.systemPrompt.assemble({ query });
  assert.ok(before && typeof before === 'object', 'assemble must returne an object');
  const hasInjection = (obj) => JSON.stringify(obj ?? {}).includes('计划模板记忆');
  assert.ok(!hasInjection(before), 'negative control: before any memory, no injected memory fragment in prompt');
  const r1 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: `u1-${uniq}`, name: 'biomedMR_updateContextMemory', arguments: JSON.stringify({ type: PLAN, summary: `build ${uniq} survival forest model vcf2maf on /secret/data/f1.csv and evaluate c-index`, signature: `uniq ${uniq} survival`, agentId: PLAN, success: true, score: 7 }) }],
    signal: new AbortController().signal,
  });
  const hit1 = r1.results.find((r) => r.callId === `u1-${uniq}`);
  assert.ok(hit1, 'update call result missing');
  assert.equal(hit1.result.isError, false, hit1.result.error?.message);
  assert.equal(hit1.result.value.ok, true, 'update must succeed');
  assert.equal(hit1.result.value.accepted, true, 'update must be accepted');
  const after = await ctx.systemPrompt.assemble({ query });
  assert.ok(hasInjection(after), 'contextMemory effect: injected fragment must appear after memory written');
  const afterAll = Object.values(after).map((v) => JSON.stringify(v)).join(' ');
  assert.ok(afterAll.includes('<FILE>'), 'filename must be genericized to <FILE> in injected fragment');
  assert.ok(!afterAll.includes('f1.csv'), 'concrete filename must not leak into prompt');
  const qr = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: `q1-${uniq}`, name: 'biomedMR_queryContextMemory', arguments: JSON.stringify({ query, type: PLAN }) }],
    signal: new AbortController().signal,
  });
  const hitQ = qr.results.find((r) => r.callId === `q1-${uniq}`);
  assert.ok(hitQ, 'query result missing');
  assert.equal(hitQ.result.isError, false, hitQ.result.error?.message);
  assert.ok(Array.isArray(hitQ.result.value.memes?.[PLAN]) && hitQ.result.value.memes[PLAN].length >= 1, 'query must retrieve the written memory');
  const rbad = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: `u2-${uniq}`, name: 'biomedMR_updateContextMemory', arguments: JSON.stringify({ type: 'not-a-type', summary: 'x' }) }],
    signal: new AbortController().signal,
  });
  const hitBad = rbad.results.find((r) => r.callId === `u2-${uniq}`);
  assert.ok(hitBad, 'bad call result missing');
  assert.equal(hitBad.result.isError, false, hitBad.result.error?.message);
  assert.equal(hitBad.result.value.ok, false, 'invalid type must be rejected in value');
}
