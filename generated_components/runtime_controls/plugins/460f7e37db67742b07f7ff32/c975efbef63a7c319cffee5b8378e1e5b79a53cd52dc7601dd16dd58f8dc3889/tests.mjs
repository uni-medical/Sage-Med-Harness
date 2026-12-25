// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore, ingestSession, retrieveEvidence, renderProfile, assembleContext, collectCausalNeighbors, createContextMemory } from './index.mjs';
function buildFixture() {
  const store = createMemoryStore({ patientId: 'patient' });
  ingestSession(store, {
    id: 'ps1',
    date: '2031-05-10',
    subject: 'patient',
    turns: [{ turn: 1, text: 'RAW positive note' }],
    facts: [
      { id: 'p-med-1', type: 'medication', entity: 'alpha', content: 'alpha item one', status: 'active', eventDate: '2031-05-10', sourceTurn: 1 },
      { id: 'p-med-2', type: 'medication', entity: 'alpha', content: 'alpha item two', status: 'active', eventDate: '2031-05-10', sourceTurn: 1 },
      { id: 'p-safety-1', type: 'safety', entity: 'flag', content: 'safety note blue', eventDate: '2031-05-10' },
      { id: 'p-other-1', subject: 'other', type: 'safety', entity: 'flag', content: 'OTHER_SECRET safety', eventDate: '2031-05-10' },
      { id: 'p-other-2', subject: 'other', type: 'medication', entity: 'alpha', content: 'OTHER_MED alpha item', status: 'active', eventDate: '2031-05-10' }
    ]
  });
  return store;
}
test('positive', () => {
  const store = buildFixture();
  const text = assembleContext(store, 'alpha item at 2031-05-10', { enable: true });
  assert.ok(text.includes('memory_cut_date: 2031-05-10'));
  assert.ok(text.includes('safety note blue'));
  assert.ok(text.includes('alpha item one'));
  assert.ok(text.includes('alpha item two'));
  assert.ok(text.includes('RAW positive note'));
  assert.ok(!text.includes('OTHER_SECRET'));
  assert.ok(!text.includes('OTHER_MED'));
});
test('negative', () => {
  const store = buildFixture();
  const text = assembleContext(store, 'alpha item at 2031-05-10', { enable: false });
  assert.equal(text, '');
  assert.ok(!text.includes('OTHER_SECRET'));
});
test('chain repetition validity safety add-only', () => {
  const store = createMemoryStore({ patientId: 'patient' });
  ingestSession(store, { id: 'c1', date: '2031-01-01', subject: 'patient', facts: [
    { id: 'm1', type: 'medication', entity: 'alpha', content: 'alpha 10', status: 'active', eventDate: '2031-01-01' },
    { id: 'safe1', type: 'safety', entity: 'flag', content: 'safety one', eventDate: '2031-01-01' }
  ] });
  ingestSession(store, { id: 'c2', date: '2031-02-01', subject: 'patient', facts: [
    { id: 'repeat-ignored', type: 'medication', entity: 'alpha', content: 'alpha 10', status: 'active', eventDate: '2031-02-01' },
    { id: 'safe2', type: 'safety', entity: 'flag', content: 'safety two', eventDate: '2031-02-01' }
  ] });
  ingestSession(store, { id: 'c3', date: '2031-03-01', subject: 'patient', facts: [
    { id: 'm2', type: 'medication', entity: 'alpha', content: 'alpha 20', status: 'active', eventDate: '2031-02-20' }
  ] });
  assert.equal(store.facts.length, 4);
  const m1 = store.factById.m1;
  const m2 = store.factById.m2;
  const safe1 = store.factById.safe1;
  const safe2 = store.factById.safe2;
  assert.equal(m1.count, 2);
  assert.equal(m1.lastMentionDate, '2031-02-01');
  assert.equal(m1.validUntil, '2031-02-20');
  assert.equal(m2.supersedes, 'm1');
  assert.equal(m2.validFrom, '2031-02-20');
  assert.equal(store.factById['repeat-ignored'], undefined);
  assert.equal(Boolean(safe1.validUntil), false);
  assert.equal(Boolean(safe2.validUntil), false);
  assert.equal(safe1.supersedes, null);
  assert.equal(safe2.supersedes, null);
  assert.equal(store.latestSessionDate, '2031-03-01');
  const profile = renderProfile(store, { charBudget: 1000 });
  assert.ok(profile.includes('safety one'));
  assert.ok(profile.includes('safety two'));
  assert.ok(profile.includes('alpha 20'));
  assert.ok(!profile.includes('alpha 10'));
});
test('profile safety untruncated and stopped separate', () => {
  const store = createMemoryStore({ patientId: 'patient' });
  const longSafety = 'SAFE_' + 'x'.repeat(300);
  ingestSession(store, {
    id: 'pf1', date: '2031-04-04', subject: 'patient',
    facts: [
      { id: 's-long', type: 'safety', entity: 'flag', content: longSafety, eventDate: '2031-01-01' },
      { id: 's-other', subject: 'other', type: 'safety', entity: 'flag', content: 'other safety hidden', eventDate: '2031-01-01' },
      { id: 'cond-1', type: 'condition', entity: 'cond', content: 'condition one', status: 'active', eventDate: '2031-01-01' },
      { id: 'med-active', type: 'medication', entity: 'alpha', content: 'alpha active', status: 'active', eventDate: '2031-01-01' },
      { id: 'med-plan', type: 'medication', entity: 'beta', content: 'beta planned', status: 'planned', eventDate: '2031-01-02' },
      { id: 'med-stop', type: 'medication', entity: 'gamma', content: 'gamma stopped', status: 'stopped', eventDate: '2031-01-03' },
      { id: 'pref-1', type: 'preference', entity: 'pref', content: 'preference one', eventDate: '2031-01-04' }
    ]
  });
  const full = renderProfile(store, { charBudget: 1000 });
  assert.ok(full.includes(longSafety));
  assert.ok(!full.includes('other safety hidden'));
  assert.ok(full.includes('condition one'));
  assert.ok(full.includes('alpha active'));
  assert.ok(full.includes('beta planned'));
  assert.ok(full.includes('gamma stopped'));
  assert.ok(full.includes('preference one'));
  const stoppedAt = full.indexOf('stopped_meds:');
  const activeAt = full.indexOf('alpha active');
  const stoppedFactAt = full.indexOf('gamma stopped');
  assert.ok(stoppedAt >= 0);
  assert.ok(activeAt >= 0 && activeAt < stoppedAt);
  assert.ok(stoppedFactAt > stoppedAt);
  const zero = renderProfile(store, { charBudget: 0 });
  assert.ok(zero.includes(longSafety));
  assert.ok(zero.includes('memory_cut_date: 2031-04-04'));
  assert.ok(!zero.includes('condition one'));
  assert.ok(!zero.includes('alpha active'));
  assert.ok(!zero.includes('gamma stopped'));
  assert.ok(!zero.includes('preference one'));
});
test('chain context date anchor causal neighbors and source window', () => {
  const store = createMemoryStore({ patientId: 'patient' });
  const facts = [
    { id: 'f1', type: 'medication', entity: 'alpha', content: 'alpha 10', status: 'active', eventDate: '2031-01-10', sourceTurn: 1, denseVector: [1, 0] },
    { id: 'f2', type: 'medication', entity: 'alpha', content: 'alpha unique_mid 20', status: 'active', eventDate: '2031-02-10', sourceTurn: 1, denseVector: [1, 0] },
    { id: 'f3', type: 'medication', entity: 'alpha', content: 'alpha 30', status: 'active', eventDate: '2031-03-10', sourceTurn: 1, denseVector: [1, 0] },
    { id: 'date-lab', type: 'lab', entity: 'unit', content: 'alpha same day', eventDate: '2031-02-15', sourceTurn: 2, denseVector: [1, 0] },
    { id: 'causal-1', type: 'lab', entity: 'unit', content: 'causal cause', eventDate: '2031-01-15', denseVector: [-1, 0] }
  ];
  for (let i = 1; i <= 8; i++) facts.push({ id: 'd' + i, type: 'lab', entity: 'unit', content: 'alpha d' + i, eventDate: '2030-01-01', denseVector: [0, 1] });
  ingestSession(store, { id: 'date-s', date: '2031-02-20', subject: 'patient', turns: [{ turn: 1, text: 'RAW_MID source text' }, { turn: 2, text: 'RAW_LAB source text' }], facts, causalLinks: [{ from: 'f2', to: 'causal-1' }] });
  const query = { text: 'alpha unique_mid 2031-02-15', denseVector: [1, 0] };
  const ret = retrieveEvidence(store, query);
  assert.equal(ret.dateWindow.start, '2031-02-15');
  assert.equal(ret.dateWindow.end, '2031-02-15');
  assert.ok(ret.chainContexts.length >= 1);
  assert.equal(ret.chainContexts[0].matchedFactId, 'f2');
  assert.equal(ret.chainContexts[0].anchorFactId, 'f2');
  assert.deepEqual(ret.chainContexts[0].facts, ['f2', 'f1']);
  assert.ok(ret.dateChannel.some(f => f.id === 'date-lab'));
  assert.ok(ret.causalNeighbors.some(f => f.id === 'causal-1'));
  assert.ok(ret.sourceWindows.some(w => w.factId === 'f2' && w.text.includes('RAW_MID')));
  const prompt = assembleContext(store, query);
  assert.ok(prompt.includes('causal cause'));
  assert.ok(prompt.includes('RAW_MID'));
  assert.ok(prompt.includes('alpha same day'));
});
test('dense fusion participates in top eight selection', () => {
  const buildDenseStore = () => {
    const store = createMemoryStore({ patientId: 'patient' });
    const facts = [];
    for (let i = 1; i <= 8; i++) facts.push({ id: 'u' + i, type: 'lab', entity: 'unit', content: 'tie', denseVector: [0, 1] });
    facts.push({ id: 'u9', type: 'lab', entity: 'unit', content: 'tie', denseVector: [1, 0] });
    ingestSession(store, { id: 'dense-s', date: '2031-01-01', subject: 'patient', facts });
    return store;
  };
  const retA = retrieveEvidence(buildDenseStore(), { text: 'tie', denseVector: [1, 0] });
  assert.equal(retA.selectedUnits.length, 8);
  assert.ok(retA.selectedUnits.some(u => u.factIds.includes('u9')));
  const retB = retrieveEvidence(buildDenseStore(), { text: 'tie', denseVector: [0, 1] });
  assert.equal(retB.selectedUnits.length, 8);
  assert.ok(!retB.selectedUnits.some(u => u.factIds.includes('u9')));
});
test('causal neighbor cap and subject filtering', () => {
  const store = createMemoryStore({ patientId: 'patient' });
  const facts = [{ id: 'seed', type: 'lab', entity: 'unit', content: 'seed', eventDate: '2031-01-01' }];
  for (let i = 1; i <= 5; i++) facts.push({ id: 'n' + i, type: 'lab', entity: 'unit', content: 'n' + i, eventDate: '2031-01-02' });
  facts.push({ id: 'n6', subject: 'other', type: 'lab', entity: 'unit', content: 'other', eventDate: '2031-01-02' });
  const links = [];
  for (let i = 1; i <= 5; i++) links.push({ from: 'seed', to: 'n' + i });
  links.push({ from: 'seed', to: 'n6' });
  ingestSession(store, { id: 'causal-s', date: '2031-01-03', subject: 'patient', facts, causalLinks: links });
  const seed = store.factById.seed;
  const got = collectCausalNeighbors(store, [seed], { patientId: 'patient', causalMax: 4 });
  assert.deepEqual(got.map(f => f.id), ['n1', 'n2', 'n3', 'n4']);
  const got2 = collectCausalNeighbors(store, [seed], { patientId: 'patient', causalMax: 4, excludeIds: ['n1'] });
  assert.deepEqual(got2.map(f => f.id), ['n2', 'n3', 'n4', 'n5']);
});
test('engine session buckets are isolated', () => {
  const engine = createContextMemory({ patientId: 'patient' });
  engine.ingestSession({ sessionId: 'iso-a', id: 'sa', date: '2031-01-01', subject: 'patient', facts: [{ id: 'a1', type: 'safety', entity: 'flag', content: 'A_ONLY' }] });
  engine.ingestSession({ sessionId: 'iso-b', id: 'sb', date: '2031-01-01', subject: 'patient', facts: [{ id: 'b1', type: 'safety', entity: 'flag', content: 'B_ONLY' }] });
  engine.setQuery('iso-a', 'A_ONLY');
  engine.setQuery('iso-b', 'B_ONLY');
  const textA = engine.render({ sessionId: 'iso-a' });
  const textB = engine.render({ sessionId: 'iso-b' });
  assert.ok(textA.includes('A_ONLY'));
  assert.ok(!textA.includes('B_ONLY'));
  assert.ok(textB.includes('B_ONLY'));
  assert.ok(!textB.includes('A_ONLY'));
});
test('invalid inputs reject', () => {
  assert.throws(() => ingestSession(null, {}), TypeError);
  assert.throws(() => ingestSession(createMemoryStore(), null), TypeError);
  assert.throws(() => retrieveEvidence(null, 'text'), TypeError);
});
export async function runtimeCheck(ctx, assert) {
  const reflected = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('medgraphCtxMemory') : null;
  let svc = reflected ?? ctx.medgraphCtxMemory ?? null;
  if (svc && typeof svc.then === 'function') svc = await svc;
  assert.ok(svc && typeof svc.ingestSession === 'function' && typeof svc.setQuery === 'function' && typeof svc.clearSession === 'function', 'medgraphCtxMemory service must be mounted');
  const tag = String(globalThis.crypto.randomUUID()).replace(/[^a-z0-9]/gi, '');
  const otherSafety = 'other_person_safety_' + tag;
  const query = 'what changed for context item ' + tag + ' at 2031-09-09';
  const assembleText = (assembled) => JSON.stringify(assembled?.sections ?? assembled ?? '');
  try {
    const before = assembleText(await ctx.systemPrompt.assemble({}));
    assert.ok(!before.includes(tag), 'tag must be absent before ingestion');
    svc.ingestSession({
      id: 'rt-session-' + tag,
      date: '2031-09-09',
      subject: 'patient',
      turns: [{ turn: 1, text: 'RAW_' + tag }],
      facts: [
        { id: 'rt-item-' + tag, type: 'condition', entity: 'item_' + tag, content: 'context item ' + tag, status: 'active', eventDate: '2031-09-09', sourceTurn: 1 },
        { id: 'rt-safety-' + tag, type: 'safety', entity: 'flag_' + tag, content: 'safety item ' + tag, eventDate: '2031-09-09' },
        { id: 'rt-other-' + tag, subject: 'other', type: 'safety', entity: 'flag_' + tag, content: otherSafety, eventDate: '2031-09-09' }
      ]
    });
    svc.setQuery(query);
    const after = assembleText(await ctx.systemPrompt.assemble({}));
    assert.ok(after.includes('memory_cut_date: 2031-09-09'), 'memory cut date must be injected');
    assert.ok(after.includes('safety item ' + tag), 'safety fact must be injected without relevance check');
    assert.ok(after.includes('context item ' + tag), 'selected matching context must be injected');
    assert.ok(after.includes('RAW_' + tag), 'source window must be injected');
    assert.ok(!after.includes(otherSafety), 'other subject facts must remain excluded');
  } finally {
    try { svc.clearQuery(); } catch (err) { void err; }
    try { svc.clearSession(); } catch (err) { void err; }
  }
}