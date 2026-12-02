// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apply,
  __test__,
} from './index.mjs';

const {
  extractAtomicMemories,
  cosineSimilarity,
  inferRelationType,
  decideTransitions,
  createStore,
  writeEntry,
  readPath,
  storeGate,
  deletionGate,
  normalizeConfig,
  renderActive,
  renderHistory,
} = __test__;

function makeCtx() {
  const sections = [];
  const contexts = [];
  const provided = new Map();
  const listeners = new Map();
  return {
    sections,
    contexts,
    provided,
    listeners,
    on(name, handler) {
      const list = listeners.get(name) || [];
      list.push(handler);
      listeners.set(name, list);
    },
    emit(name, ...args) {
      for (const handler of listeners.get(name) || []) handler(...args);
    },
    systemPrompt: {
      section(s) { sections.push(s); },
      context(c) { contexts.push(c); },
      assemble(context = {}) {
        return {
          sections: sections.map((s) => ({ name: s.name, order: s.order, text: typeof s.text === 'function' ? s.text(context) : s.text })),
          contexts: contexts.map((c) => ({ name: c.name, order: c.order, text: typeof c.text === 'function' ? c.text(context) : c.text })),
          variables: {},
          tools: [],
        };
      },
    },
    provide(key, value) { provided.set(key, value); },
  };
}

function claimedMessage(id, text) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}

test('extractAtomicMemories splits clauses and detects negation', () => {
  const mems = extractAtomicMemories('Lisinopril dose is 10 mg. Patient denies chest pain.', 0);
  assert.equal(mems.length, 2);
  assert.equal(mems[0].polarity, 'positive');
  assert.equal(mems[1].polarity, 'negative');
  assert.equal(mems[0].key, 'lisinopril-dose');
});

test('extractAtomicMemories rejects non-string input', () => {
  assert.throws(() => extractAtomicMemories(null), /must be a string/);
});

test('cosineSimilarity is 1 for identical text and 0 for disjoint', () => {
  assert.equal(cosineSimilarity('chest pain', 'chest pain'), 1);
  assert.equal(cosineSimilarity('chest pain', 'renal function'), 0);
  assert.equal(cosineSimilarity('', 'anything'), 0);
});

test('inferRelationType returns restatement for same key', () => {
  const a = { key: 'dose', text: 'dose is 10 mg' };
  const b = { key: 'dose', text: 'dose is 20 mg' };
  assert.equal(inferRelationType(a, b), 'restatement');
});

test('inferRelationType links a medication to the condition it treats', () => {
  const medication = { key: 'lisinopril-dose', text: 'Lisinopril dose is 20 mg' };
  const condition = { key: 'blood-pressure', text: 'Blood pressure is elevated' };
  assert.equal(inferRelationType(condition, medication), 'treatment-for');
  assert.equal(inferRelationType(medication, condition), 'treatment-for');
});

test('decideTransitions supersedes positive with negative same key', () => {
  const nm = { id: 'n1', key: 'chest-pain', polarity: 'negative', status: 'ongoing', text: 'denies chest pain' };
  const cand = [{ m: { id: 'a1', key: 'chest-pain', polarity: 'positive', status: 'ongoing', text: 'chest pain', store: 'active' } }];
  const t = decideTransitions([nm], cand);
  assert.equal(t.length, 1);
  assert.equal(t[0].memoryId, 'a1');
  assert.equal(t[0].reason, 'negated-by-newer-evidence');
});

test('decideTransitions reports resolution before negation for a resolved claim', () => {
  const nm = { id: 'n1', key: 'chest-pain', polarity: 'negative', status: 'resolved', text: 'chest pain is resolved' };
  const cand = [{ m: { id: 'a1', key: 'chest-pain', polarity: 'negative', status: 'ongoing', text: 'chest pain is not present', store: 'active' } }];
  const t = decideTransitions([nm], cand);
  assert.equal(t.length, 1);
  assert.equal(t[0].reason, 'resolved-by-newer-evidence');
});

test('decideTransitions does not supersede different keys', () => {
  const nm = { id: 'n1', key: 'renal', polarity: 'positive', status: 'ongoing', text: 'renal ok' };
  const cand = [{ m: { id: 'a1', key: 'chest-pain', polarity: 'positive', status: 'ongoing', text: 'chest pain', store: 'active' } }];
  assert.equal(decideTransitions([nm], cand).length, 0);
});

test('writeEntry moves superseded memory to history with successor link', () => {
  const cfg = normalizeConfig({});
  const store = createStore();
  writeEntry(store, 'Lisinopril dose is 10 mg', cfg, cosineSimilarity);
  assert.equal(store.active.length, 1);
  writeEntry(store, 'Lisinopril dose is 20 mg', cfg, cosineSimilarity);
  assert.equal(store.active.length, 1);
  assert.equal(store.history.length, 1);
  assert.equal(store.history[0].transitionReason, 'superseded-by-newer-value');
  assert.ok(store.history[0].successorId);
});

test('writes link new assertions into the typed relation graph', () => {
  const cfg = normalizeConfig({});
  const store = createStore();
  writeEntry(store, 'Lisinopril dose is 10 mg', cfg, cosineSimilarity);
  writeEntry(store, 'Lisinopril dose is 20 mg', cfg, cosineSimilarity);
  writeEntry(store, 'Blood pressure is elevated', cfg, cosineSimilarity);
  const types = new Set(store.edges.map((e) => e.type));
  assert.ok(types.has('restatement'));
  assert.ok([...types].some((type) => type !== 'restatement'));
  assert.ok(store.edges.every((e) => __test__.RELATION_TYPES.includes(e.type)));
  assert.ok(store.edges.every((e) => e.weight > 0));
});

test('writeEntry archives resolved memory directly', () => {
  const cfg = normalizeConfig({});
  const store = createStore();
  writeEntry(store, 'Chest pain resolved', cfg, cosineSimilarity);
  assert.equal(store.active.length, 0);
  assert.equal(store.history.length, 1);
  assert.equal(store.history[0].transitionReason, 'resolved-at-write');
});

test('storeGate omits history when active is sufficient', () => {
  const cfg = normalizeConfig({ storeGateThreshold: 0.3, historyNecessityThreshold: 0.5 });
  const activeHits = [{ m: { id: 'a' }, score: 0.9 }];
  const historyHits = [{ m: { id: 'h' }, score: 0.4 }];
  const gate = storeGate('q', activeHits, historyHits, cfg, cosineSimilarity);
  assert.equal(gate.serveHistory, false);
});

test('storeGate serves history when necessity exceeds threshold', () => {
  const cfg = normalizeConfig({ storeGateThreshold: 0.3, historyNecessityThreshold: 0.2 });
  const activeHits = [{ m: { id: 'a' }, score: 0.2 }];
  const historyHits = [{ m: { id: 'h' }, score: 0.8 }];
  const gate = storeGate('q', activeHits, historyHits, cfg, cosineSimilarity);
  assert.equal(gate.serveHistory, true);
});

test('readPath returns empty history when gate rejects', () => {
  const cfg = normalizeConfig({ storeGateThreshold: 0.9, historyNecessityThreshold: 0.9 });
  const store = createStore();
  writeEntry(store, 'Lisinopril dose is 10 mg', cfg, cosineSimilarity);
  writeEntry(store, 'Lisinopril dose is 20 mg', cfg, cosineSimilarity);
  const result = readPath(store, 'lisinopril dose', cfg, cosineSimilarity);
  assert.equal(result.history.length, 0);
  assert.equal(result.gate.serveHistory, false);
});

test('deletionGate removes only high-scoring unprotected history', () => {
  const cfg = normalizeConfig({ deletionThreshold: 0.8, protectedKeys: ['dose'] });
  const store = createStore();
  store.history = [
    { id: 'h1', key: 'mood', text: 'temporary humidifier setting' },
    { id: 'h2', key: 'dose', text: 'temporary dose change' },
    { id: 'h3', key: 'pain', text: 'ongoing persistent pain' },
  ];
  const removed = deletionGate(store, cfg, __test__.defaultDeletionScore);
  assert.equal(removed.length, 1);
  assert.equal(removed[0].id, 'h1');
  assert.equal(store.history.length, 2);
});

test('normalizeConfig rejects invalid budgets', () => {
  assert.throws(() => normalizeConfig({ activeBudget: -1 }), /non-negative integer/);
  assert.throws(() => normalizeConfig({ historyBudget: 1.5 }), /non-negative integer/);
});

test('renderActive and renderHistory produce readable text', () => {
  const store = createStore();
  store.active = [{ id: 'a', key: 'dose', text: 'dose is 20 mg' }];
  assert.match(renderActive(store), /ACTIVE/);
  assert.match(renderActive(store), /dose is 20 mg/);
  const h = renderHistory([{ m: { id: 'h', key: 'dose', text: 'dose is 10 mg', transitionReason: 'superseded-by-newer-value', successorId: 'a' } }]);
  assert.match(h, /HISTORY/);
  assert.match(h, /successor a/);
});

test('apply registers prefixed section and context and provides service', () => {
  const ctx = makeCtx();
  const service = apply(ctx, {});
  assert.ok(ctx.provided.has('stamStateMemory'));
  assert.equal(ctx.sections.length, 1);
  assert.equal(ctx.sections[0].name, 'stam-state-memory');
  assert.equal(ctx.contexts.length, 1);
  assert.equal(ctx.contexts[0].name, 'stam-state-memory');
  service.write('Lisinopril dose is 10 mg');
  const assembled = ctx.systemPrompt.assemble();
  assert.match(assembled.sections[0].text, /Lisinopril dose is 10 mg/);
});

test('apply injects HISTORY only from the claimed current query', () => {
  const ctx = makeCtx();
  const service = apply(ctx, {});
  service.write('Metformin dose is 500 mg');
  service.write('Chest pain is resolved per discharge note DR-4471');

  const unclaimed = ctx.systemPrompt.assemble({ agent: { id: 'agent-1' } });
  assert.equal(unclaimed.contexts[0].text, '');

  ctx.emit('agent/inbox/claimed', {
    agent: { id: 'agent-1' },
    message: claimedMessage('msg-1', 'Chest pain resolved at discharge?'),
    turn: 1,
  });
  const historical = ctx.systemPrompt.assemble({ agent: { id: 'agent-1' } });
  assert.match(historical.contexts[0].text, /DR-4471/);
  assert.equal((historical.contexts[0].text.match(/DR-4471/g) || []).length, 1);

  ctx.emit('agent/inbox/claimed', {
    agent: { id: 'agent-1' },
    message: claimedMessage('msg-2', 'What is the current metformin dose?'),
    turn: 2,
  });
  const current = ctx.systemPrompt.assemble({ agent: { id: 'agent-1' } });
  assert.doesNotMatch(current.contexts[0].text, /DR-4471/);

  ctx.emit('session/event', { id: 'agent-1' }, { type: 'turn/end', data: { turn: 2 } });
  const cleared = ctx.systemPrompt.assemble({ agent: { id: 'agent-1' } });
  assert.equal(cleared.contexts[0].text, '');
});

test('apply rejects invalid config', () => {
  const ctx = makeCtx();
  assert.throws(() => apply(ctx, { activeBudget: -2 }), /non-negative integer/);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.stamStateMemory;
  assert.ok(service, 'stamStateMemory service must be provided');

  service.write('Lisinopril dose is 10 mg');
  service.write('Lisinopril dose is 20 mg');
  const snap = service.snapshot();
  assert.equal(snap.active.length, 1, 'only current dose should remain active');
  assert.equal(snap.history.length, 1, 'superseded dose should be archived');
  assert.equal(snap.history[0].transitionReason, 'superseded-by-newer-value');
  assert.ok(snap.history[0].successorId, 'archived memory must link to successor');

  const read = service.read('lisinopril dose');
  assert.ok(Array.isArray(read.active));
  assert.ok(read.gate && typeof read.gate.serveHistory === 'boolean');

  assert.throws(() => service.read(null), /must be a string/);

  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(assembled.contexts), 'assemble must return contexts');
  const sectionTexts = assembled.sections.map((s) => s.text).join('\n');
  assert.match(sectionTexts, /Lisinopril dose is 20 mg/, 'active state must appear in assembled prompt');
  assert.doesNotMatch(sectionTexts, /Lisinopril dose is 10 mg/, 'superseded value must not appear as active');

  const removed = service.runDeletionGate(() => 0.99);
  assert.ok(Array.isArray(removed));
  assert.equal(service.snapshot().history.length, 0, 'deletion gate should clear archived memories');
}