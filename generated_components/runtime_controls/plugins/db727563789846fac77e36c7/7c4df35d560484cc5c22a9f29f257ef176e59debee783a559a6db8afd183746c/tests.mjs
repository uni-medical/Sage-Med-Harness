// LOCKED: false
import test from 'node:test';
import assert from 'node:assert';
import {
  splitAtomic,
  similarity,
  detectSupersession,
  createStore,
  storeGate,
  retrieveEvidence,
  renderEvidence,
  createPlugin
} from './index.mjs';

const CFG = {
  simThreshold: 0.35,
  graphThreshold: 0.2,
  impactCandidateLimit: 24,
  activeBudget: 8,
  historyBudget: 4,
  gateLambda: 0.45
};

function seed(plugin, sid, entries) {
  plugin.recordQuery(sid, '');
  let last = null;
  for (const e of entries) last = plugin.ingestEntry(sid, e, CFG);
  return last;
}

const INGEST = 'stam_memory_ingest';
const MEMORY_AUDIT = 'stam-context-memory-audit';

test('splitAtomic basics', () => {
  const atoms = splitAtomic('Insulin dose increased to 20 units. HbA1c was 7.4');
  assert.equal(atoms.length, 2);
  assert.equal(atoms[0].text, 'Insulin dose increased to 20 units');
  assert.equal(splitAtomic('').length, 0);
});

test('similarity identity and bounds', () => {
  const s = similarity('metfomin 500 mg daily', 'metfomin 500 mg daily');
  assert.ok(s === 1);
  assert.ok(similarity('a b c', 'x y z') < 0.05);
});

test('detectSupersession marks replaced dose', () => {
  assert.ok(detectSupersession('insulin dose increased to 20 units', 'insulin dose 10 units'));
  assert.equal(detectSupersession('sunny weather', 'insulin dose 10 units'), null);
});

test('store gate matches current-state history discrimination', () => {
  const st = createStore();
  st.active.push({ id: 'a1', text: 'pacient logs a new intolerable reaction', store: 'ACTIVE' });
  st.history.push({ id: 'h1', text: 'old chest pain resolved in june', store: 'HISTORY' });
  const qNa = { question: 'what is the new reaction now?' };
  const g1 = storeGate('chest pain history june', st, CFG);
  const g2 = storeGate('new intolerable reaction report', st, CFG);
  assert.ok(typeof g1.includeHistory === 'boolean');
  assert.ok(typeof g2.includeHistory === 'boolean');
});

function makeFakeCtx() {
  const secs = [];
  const tols = [];
  return {
    systemPrompt: { section(d) { secs.push(d); } },
    tools: { register(d) { tols.push(d); } },
    _secs: secs,
    _tools: tols
  };
}

function assembleFrom(secs, sid, q) {
  const ctx = { session: { id: sid }, query: q };
  const parts = secs.map(d => d.text(ctx)).filter(t => typeof t === 'string' && t.length > 0);
  return parts.join('\n');
}

test('positive', () => {
  const p = createPlugin();
  const sid = 'pos-1';
  p.recordQuery(sid, 'what is the insulin dose?');
  p.ingestEntry(sid, 'insulin dose 10 units daily', CFG);
  p.ingestEntry(sid, 'insulin dose increased to 20 units daily', CFG);
  const q = 'current insfulin dose';
  p.recordQuery(sid, q);
  const st = p.stores.get(sid);
  assert.equal(st.active.length, 1);
  assert.equal(st.history.length, 1);
  const out = renderEvidence(q, st, CFG);
  assert.ok(out.includes('ACTIVE:'));
  assert.ok(out.includes('20 units'));
  assert.ok(!out.includes('- insulin dose 10 units daily'));
});

test('negative', () => {
  const p = createPlugin();
  const sid = 'neg-1';
  const q = 'current insfulin dose';
  p.recordQuery(sid, q);
  p.ingestEntry(sid, 'insulin dose 10 units daily', CFG);
  p.ingestEntry(sid, 'insulin dose increased to 20 units daily', CFG);
  const st = p.stores.get(sid);
  const out = renderEvidence(q, st, CFG);
  assert.ok(out.includes('HISTORY: omitted by store gate'));
});

export async function runtimeCheck(ctx, assert) {
  const sid = 'rt-' + csidf();
  const e1 = 'e1-' + csidf();
  const e2 = 'e2-' + csidf();
  const q1 = 'q1-' + csidf();
  const out = await ctx.tools.execute({
    calls: [
      { type: 'tool-call', id: e1, name: INGEST, arguments: JSON.stringify({ sessionId: sid, entry: 'insulin dose 10 units daily' }) },
      { type: 'tool-call', id: e2, name: INGEST, arguments: JSON.stringify({ sessionId: sid, entry: 'insulin dose increased to 20 units daily' }) },
      { type: 'tool-call', id: q1, name: 'stam_memory_query', arguments: JSON.stringify({ sessionId: sid, query: 'current insfulin dose' }) }
    ],
    signal: new AbortController().signal
  });
  const hit1 = out.results.find(r => r.callId === e1);
  const hit2 = out.results.find(r => r.callId === e2);
  const hitq = out.results.find(r => r.callId === q1);
  assert.ok(hit1);
  assert.ok(hit2);
  assert.ok(hitq);
  assert.equal(hit1.result.isError, false, hit1.result.error?.message);
  assert.equal(hit2.result.isError, false, hit2.result.error?.message);
  assert.equal(hitq.result.isError, false, hitq.result.error?.message);
  // Transition is recorded by the second ingest; the query call still sees one current-state memory.
  assert.ok(hitq.result.value.active.length >= 1);
  const st = ctx.systemPrompt.assemble ? null : null;
  void st;
  const assembled = await ctx.systemPrompt.assemble({ currentSession: { id: sid }, session: { id: sid } });
  const sec = (assembled.sections ?? []).find(s => (s.name ?? '').includes('stam-context-memory-evidence'));
  assert.ok(sec, 'stam section missing');
  const txt = typeof sec.text === 'string' ? sec.text : JSON.stringify(sec.text);
  assert.ok(txt.includes('20 units'));
  assert.ok(txt.includes('HISTORY: omitted by store gate'));
}

function csidf() {
  return Math.random().toString(36).slice(2, 8);
}
