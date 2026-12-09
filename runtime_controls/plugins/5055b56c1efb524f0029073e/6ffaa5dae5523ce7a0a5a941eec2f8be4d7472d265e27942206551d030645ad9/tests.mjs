// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  createEntry,
  scoreEntry,
  rankEntries,
  renderEntries,
  reviseEntry,
  __internals,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
});

test('createEntry normalizes and defaults', () => {
  const e = createEntry(
    { key: 'k1', taskType: 'data-analysis', summary: 'Found X', tags: ['a'], evidence: [{ kind: 'notebook', ref: 'nb1' }] },
    { id: 'id-1', now: '2025-01-01T00:00:00.000Z' },
  );
  assert.equal(e.id, 'id-1');
  assert.equal(e.key, 'k1');
  assert.equal(e.taskType, 'data-analysis');
  assert.equal(e.summary, 'Found X');
  assert.deepEqual(e.tags, ['a']);
  assert.deepEqual(e.evidence, [{ kind: 'notebook', ref: 'nb1' }]);
  assert.equal(e.revision, 1);
  assert.equal(e.createdAt, '2025-01-01T00:00:00.000Z');
});

test('createEntry rejects invalid input', () => {
  assert.throws(() => createEntry(null), TypeError);
  assert.throws(() => createEntry({ key: '', taskType: 'other', summary: 's' }), TypeError);
  assert.throws(() => createEntry({ key: 'k', taskType: 'bogus', summary: 's' }), TypeError);
  assert.throws(() => createEntry({ key: 'k', taskType: 'other', summary: '' }), TypeError);
  assert.throws(() => createEntry({ key: 'k', taskType: 'other', summary: 's', tags: 'notarray' }), TypeError);
  assert.throws(() => createEntry({ key: 'k', taskType: 'other', summary: 's', evidence: [{}] }), TypeError);
});

test('scoreEntry counts token hits', () => {
  const e = createEntry({ key: 'nucleotide', taskType: 'data-analysis', summary: 'Nucleotide salvage increased', tags: ['metabolomics'] });
  assert.equal(scoreEntry(e, 'nucleotide'), 1);
  assert.equal(scoreEntry(e, 'nucleotide metabolomics'), 2);
  assert.equal(scoreEntry(e, 'zzz'), 0);
  assert.equal(scoreEntry(e, ''), 0);
});

test('rankEntries orders by score then recency', () => {
  const a = createEntry({ key: 'a', taskType: 'other', summary: 'alpha beta' }, { id: 'a', now: '2025-01-01T00:00:00.000Z' });
  const b = createEntry({ key: 'b', taskType: 'other', summary: 'alpha' }, { id: 'b', now: '2025-01-02T00:00:00.000Z' });
  const c = createEntry({ key: 'c', taskType: 'other', summary: 'gamma' }, { id: 'c', now: '2025-01-03T00:00:00.000Z' });
  // Score dominates recency: `a` matches two query tokens, so it outranks the newer `b`.
  assert.equal(scoreEntry(a, 'alpha beta'), 2);
  assert.equal(scoreEntry(b, 'alpha beta'), 1);
  assert.deepEqual(rankEntries([b, a, c], 'alpha beta', 10).map((e) => e.key), ['a', 'b']);
  assert.deepEqual(rankEntries([b, a, c], 'alpha beta', 1).map((e) => e.key), ['a']);
  // Zero-score entries are filtered out before the limit is applied.
  assert.deepEqual(rankEntries([a, b, c], 'alpha', 10).map((e) => e.key), ['b', 'a']);
  // Equal scores fall back to the most recently updated entry, then to id order.
  const older = createEntry({ key: 'older', taskType: 'other', summary: 'alpha' }, { id: 'older', now: '2025-01-01T00:00:00.000Z' });
  const newer = createEntry({ key: 'newer', taskType: 'other', summary: 'alpha' }, { id: 'newer', now: '2025-01-02T00:00:00.000Z' });
  assert.deepEqual(rankEntries([older, newer], 'alpha', 10).map((e) => e.key), ['newer', 'older']);
  const p = createEntry({ key: 'p', taskType: 'other', summary: 'alpha' }, { id: 'p', now: '2025-01-01T00:00:00.000Z' });
  const q = createEntry({ key: 'q', taskType: 'other', summary: 'alpha' }, { id: 'q', now: '2025-01-01T00:00:00.000Z' });
  assert.deepEqual(rankEntries([q, p], 'alpha', 10).map((e) => e.key), ['p', 'q']);
  assert.deepEqual(rankEntries([a, b, c], 'zzz', 10), []);
  assert.throws(() => rankEntries([a], 'x', -1), TypeError);
});

test('renderEntries includes evidence and source', () => {
  const e = createEntry({
    key: 'k',
    taskType: 'literature-search',
    summary: 'Paper supports claim',
    tags: ['lit'],
    source: 'agent-1',
    evidence: [{ kind: 'paper', ref: 'doi:10.1/x', note: 'primary' }],
  });
  const text = renderEntries([e]);
  assert.match(text, /literature-search/);
  assert.match(text, /doi:10\.1\/x/);
  assert.match(text, /agent-1/);
  assert.equal(renderEntries([]), '');
});

test('reviseEntry bumps revision and preserves createdAt', () => {
  const e = createEntry({ key: 'k', taskType: 'other', summary: 'v1' }, { id: 'i', now: '2025-01-01T00:00:00.000Z' });
  const r = reviseEntry(e, { summary: 'v2' }, { now: '2025-01-02T00:00:00.000Z' });
  assert.equal(r.revision, 2);
  assert.equal(r.summary, 'v2');
  assert.equal(r.createdAt, '2025-01-01T00:00:00.000Z');
  assert.equal(r.updatedAt, '2025-01-02T00:00:00.000Z');
  assert.throws(() => reviseEntry(e, { taskType: 'nope' }), TypeError);
});

test('apply registers service and prompt section with unique prefix', () => {
  const sections = [];
  const contexts = [];
  const provided = new Map();
  const fakeCtx = {
    provide: (k, v) => provided.set(k, v),
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
  };
  const svc = apply(fakeCtx, {});
  assert.ok(provided.has(__internals.SERVICE_KEY));
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, __internals.SECTION_NAME);
  assert.ok(sections[0].name.startsWith('kosmosWorldModel'));
  assert.equal(contexts.length, 1);
  assert.ok(contexts[0].name.startsWith('kosmosWorldModel'));
  assert.equal(typeof sections[0].text, 'function');
  assert.match(sections[0].text(), /no entries yet/);
  assert.equal(contexts[0].text(), '');
  svc.put({ key: 'k', taskType: 'data-analysis', summary: 'salvage pathway up' });
  svc.setActiveQuery('salvage');
  assert.match(sections[0].text(), /salvage pathway up/);
  // The dynamic context names in-scope keys only, so the summary is never injected twice.
  assert.equal(contexts[0].text(), 'World-model entries in scope: k');
  // Clearing the focus stops injecting summaries but reports that entries are stored.
  svc.setActiveQuery('');
  assert.match(sections[0].text(), /no focus query set/);
  assert.match(sections[0].text(), /1 world-model entry stored/);
  assert.ok(!sections[0].text().includes('salvage pathway up'));
  assert.equal(contexts[0].text(), '');
  assert.equal(svc.size(), 1);
});

test('apply seeds entries and tracks revisions', () => {
  const fakeCtx = { provide: () => {}, systemPrompt: { section: () => {}, context: () => {} } };
  const svc = apply(fakeCtx, {
    seedEntries: [{ key: 'k', taskType: 'other', summary: 'seed' }],
    initialQuery: 'seed',
  });
  assert.equal(svc.size(), 1);
  svc.put({ key: 'k', taskType: 'other', summary: 'seed v2' });
  assert.equal(svc.get('k').revision, 2);
  assert.equal(svc.revisions('k').length, 1);
  assert.equal(svc.revisions('k')[0].summary, 'seed');
});

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx, 'ctx required');
  assert.ok(ctx.systemPrompt, 'systemPrompt service required');
  // The host self-check probes this export with only `ctx`; independent checks additionally pass entryId and role.
  if (role !== undefined) assert.equal(role, 'contextMemory', 'declared role must remain contextMemory');

  const serviceKey = __internals.SERVICE_KEY;
  const svc = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get(serviceKey) : ctx.get?.(serviceKey);
  assert.ok(svc, `service ${serviceKey} must be provided by plugin ${entryId ?? name}`);
  for (const method of ['put', 'get', 'list', 'query', 'revisions', 'size', 'setActiveQuery']) {
    assert.equal(typeof svc[method], 'function', `service ${serviceKey} must expose ${method}()`);
  }

  const nonce = globalThis.crypto.randomUUID().slice(0, 8);
  const key = `runtime-check-${nonce}`;
  const marker = `WMCHECK-${nonce}`;
  const ref = `nb://runtime-check-${nonce}/probe.ipynb`;

  // Baseline assemble before mutation: the marker cannot pre-exist.
  const before = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(before.sections) && Array.isArray(before.contexts), 'assemble must return sections and contexts');
  const beforeText = [...before.sections, ...before.contexts].map((part) => part.text).join('\n');
  assert.ok(!beforeText.includes(marker), 'marker must not pre-exist');

  // Mutate state through the real service, then focus the query on the new entry.
  const entry = svc.put({
    key,
    taskType: 'data-analysis',
    summary: `${marker} nucleotide salvage increased`,
    tags: ['runtime-check'],
    evidence: [{ kind: 'notebook', ref }],
  });
  assert.equal(entry.revision, 1);
  svc.setActiveQuery('nucleotide salvage');

  // Re-assemble and verify the mutation is visible in real prompt output exactly once.
  const after = await ctx.systemPrompt.assemble({});
  const afterSections = after.sections.map((s) => s.text).join('\n');
  const afterContexts = after.contexts.map((c) => c.text).join('\n');
  assert.ok(afterSections.includes(marker), 'updated state must appear in assembled prompt');
  assert.ok(afterSections.includes(ref), 'evidence ref must appear in assembled prompt');
  assert.equal(afterSections.split(marker).length - 1, 1, 'summary must be injected exactly once');
  assert.ok(!afterContexts.includes(marker), 'context must not repeat the summary');
  assert.ok(afterContexts.includes(key), 'context must list the in-scope key');

  // Focus switching changes what is injected.
  svc.setActiveQuery('perovskite humidity');
  const switched = await ctx.systemPrompt.assemble({});
  assert.ok(!switched.sections.map((s) => s.text).join('\n').includes(marker), 'out-of-focus entry must not be injected');

  // Revision path: bump revision, keep createdAt, retain the previous summary.
  const revised = svc.put({ key, taskType: 'data-analysis', summary: `${marker} revised nucleotide salvage summary` });
  assert.equal(revised.revision, 2);
  assert.equal(revised.createdAt, entry.createdAt);
  const revisionHistory = svc.revisions(key);
  assert.equal(revisionHistory.length, 1);
  assert.equal(revisionHistory[0].summary, entry.summary);
  svc.setActiveQuery('nucleotide salvage');
  const revisedText = (await ctx.systemPrompt.assemble({})).sections.map((s) => s.text).join('\n');
  assert.equal(revisedText.split(marker).length - 1, 1);
  assert.ok(revisedText.includes('revised nucleotide salvage summary'), 'new summary must be injected');
  assert.ok(!revisedText.includes('salvage increased'), 'superseded summary must stop being injected');

  // Rejection path: invalid or missing input must throw.
  assert.throws(() => svc.put({ key: '', taskType: 'other', summary: 'x' }), TypeError);
  assert.throws(() => svc.put({ key, taskType: 'not-a-type', summary: 'x' }), TypeError);
  assert.throws(() => svc.get(''), TypeError);

  // Query path returns the entry; a query sharing no token with any entry returns nothing.
  const hits = svc.query(marker, 5);
  assert.ok(hits.some((e) => e.key === key));
  assert.deepEqual(svc.query('zzzunmatchedquerytoken', 5), []);
  assert.ok(svc.list().some((e) => e.key === key));
  assert.ok(svc.size() >= 1);
}
