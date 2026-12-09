// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  cleanText,
  chunkText,
  buildChunks,
  graphRetrieve,
  decomposeQuery,
  denseRetrieve,
  dedupeCandidates,
  rerankCandidates,
  runEvidencePipeline,
  formatEvidenceContext,
  DEFAULTS,
} from './index.mjs';

const SERVICE_NAME = 'amdEvidenceContext';

/**
 * Minimal in-memory host used by unit tests only. runtimeCheck() never uses a stub:
 * it reads the service installed on the real DSH context.
 */
function createHostStub() {
  const sections = new Map();
  const services = new Map();
  let provideCalls = 0;
  const ctx = {
    provide(serviceName, value) {
      provideCalls += 1;
      services.set(serviceName, value);
      return () => services.delete(serviceName);
    },
    reflect: { get(serviceName) { return services.get(serviceName); } },
    systemPrompt: {
      section(entry) {
        sections.set(entry.name, entry);
        return () => sections.delete(entry.name);
      },
      async assemble() {
        return {
          sections: [...sections.values()].map((entry) => ({
            name: entry.name,
            text: typeof entry.text === 'function' ? entry.text() : String(entry.text ?? ''),
            interpolate: entry.interpolate,
          })),
          contexts: [],
        };
      },
    },
  };
  return { ctx, sections, services, provides: () => provideCalls };
}

test('plugin metadata', () => {
  assert.equal(name, 'amd-evidence-context');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('cleanText normalizes whitespace and blank lines', () => {
  assert.equal(cleanText('  a\r\n\r\n\r\nb   c  '), 'a\n\nb c');
  assert.throws(() => cleanText(42), TypeError);
});

test('chunkText respects size and overlap', () => {
  const text = 'x'.repeat(1000);
  const chunks = chunkText(text, { chunkSize: 300, chunkOverlap: 40 });
  assert.ok(chunks.length >= 4);
  for (const c of chunks) assert.ok(c.length <= 300);
  assert.equal(chunks.join('').length >= 1000, true);
  assert.deepEqual(chunkText('   ', {}), []);
  assert.throws(() => chunkText('abc', { chunkSize: 10, chunkOverlap: 10 }), RangeError);
  assert.throws(() => chunkText('abc', { chunkSize: 0 }), RangeError);
});

test('chunkText prefers paragraph boundaries', () => {
  const text = `${'a'.repeat(200)}\n\n${'b'.repeat(200)}`;
  const chunks = chunkText(text, { chunkSize: 300, chunkOverlap: 0 });
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0], 'a'.repeat(200));
  assert.equal(chunks[1], 'b'.repeat(200));
});

test('buildChunks attaches provenance metadata', () => {
  const chunks = buildChunks({ id: 'doc1', text: 'hello world', page: 3, source: 'AAO' }, {});
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].chunkId, 'doc1#0');
  assert.equal(chunks[0].docId, 'doc1');
  assert.equal(chunks[0].page, 3);
  assert.equal(chunks[0].source, 'AAO');
  assert.equal(typeof chunks[0].fingerprint, 'string');
  assert.throws(() => buildChunks({ text: 'x' }), TypeError);
});

test('graphRetrieve bounds hops and facts', () => {
  const graph = {
    nodes: [
      { id: 'a', label: 'AMD' },
      { id: 'b', label: 'anti-VEGF' },
      { id: 'c', label: 'OCT' },
      { id: 'd', label: 'unreachable' },
    ],
    edges: [
      { from: 'a', to: 'b', relation: 'treated_by' },
      { from: 'b', to: 'c', relation: 'monitored_by' },
      { from: 'c', to: 'd', relation: 'far' },
    ],
  };
  const facts = graphRetrieve(graph, ['a'], { maxGraphHops: 2, maxGraphFacts: 6 });
  assert.equal(facts.length, 2);
  assert.equal(facts[0].relation, 'treated_by');
  assert.equal(facts[1].hop, 2);
  const limited = graphRetrieve(graph, ['a'], { maxGraphHops: 1, maxGraphFacts: 6 });
  assert.equal(limited.length, 1);
  const capped = graphRetrieve(graph, ['a'], { maxGraphHops: 2, maxGraphFacts: 1 });
  assert.equal(capped.length, 1);
  assert.throws(() => graphRetrieve(graph, [], {}), TypeError);
  // Unknown seeds are rejected instead of silently retrieving nothing.
  assert.throws(() => graphRetrieve({ nodes: [], edges: [] }, ['a'], {}), TypeError, 'seed must exist in the graph');
  assert.throws(() => graphRetrieve(graph, ['missing'], {}), TypeError, 'seed must exist in the graph');
  assert.throws(() => graphRetrieve(graph, [42], {}), TypeError);
});

test('decomposeQuery uses graph facts and caps sub-queries', () => {
  const facts = [
    { fromLabel: 'AMD', relation: 'treated_by', toLabel: 'anti-VEGF' },
    { fromLabel: 'anti-VEGF', relation: 'monitored_by', toLabel: 'OCT' },
  ];
  const subs = decomposeQuery('interval?', facts, { maxSubQueries: 2 });
  assert.equal(subs.length, 2);
  assert.equal(subs[0], 'interval?');
  assert.ok(subs[1].includes('AMD treated_by anti-VEGF'));
  assert.deepEqual(decomposeQuery('q', [], {}), ['q']);
  assert.throws(() => decomposeQuery('', [], {}), TypeError);
});

test('denseRetrieve ranks and caps candidates', () => {
  const chunks = buildChunks({ id: 'd', text: 'macular fluid recurrence interval' }, {});
  const other = buildChunks({ id: 'e', text: 'unrelated text about weather' }, {});
  const ranked = denseRetrieve([...chunks, ...other], ['macular fluid'], { denseTopK: 1 });
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].chunk.docId, 'd');
  assert.throws(() => denseRetrieve([], [], {}), TypeError);
});

test('dedupeCandidates removes identical text', () => {
  const a = buildChunks({ id: 'a', text: 'same text' }, {})[0];
  const b = buildChunks({ id: 'b', text: 'same text' }, {})[0];
  const out = dedupeCandidates([{ chunk: a, score: 1 }, { chunk: b, score: 0.5 }]);
  assert.equal(out.length, 1);
  assert.equal(out[0].chunk.docId, 'a');
});

test('rerankCandidates applies custom reranker and cap', () => {
  const a = buildChunks({ id: 'a', text: 'alpha' }, {})[0];
  const b = buildChunks({ id: 'b', text: 'beta' }, {})[0];
  const out = rerankCandidates(
    [{ chunk: a, score: 1 }, { chunk: b, score: 1 }],
    'q',
    { finalTopK: 1, reranker: (_q, text) => (text === 'beta' ? 0.9 : 0.1) },
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].chunk.docId, 'b');
  // A non-finite score is a contract violation as soon as a candidate is scored.
  assert.throws(
    () => rerankCandidates([{ chunk: a, score: 1 }], 'q', { reranker: () => NaN }),
    TypeError,
  );
});

test('runEvidencePipeline end-to-end with citations', () => {
  const chunks = buildChunks({ id: 'g', text: 'treat and extend interval extension criteria', page: 7, source: 'EURETINA' }, {});
  const result = runEvidencePipeline(
    { question: 'interval extension criteria', chunks },
    { finalTopK: 1, denseTopK: 5 },
  );
  assert.equal(result.citations.length, 1);
  assert.equal(result.citations[0].ref, '[E1]');
  assert.equal(result.citations[0].page, 7);
  assert.equal(result.facts.length, 0);
  assert.throws(() => runEvidencePipeline({ question: '' }, {}), TypeError);
});

test('runEvidencePipeline deduplicates local and online copies and keeps online provenance', () => {
  const duplicated = 'intraretinal fluid recurrence requires shortening the anti-VEGF interval';
  const result = runEvidencePipeline(
    {
      question: 'intraretinal fluid recurrence shortening the anti-VEGF interval',
      chunks: [
        ...buildChunks({ id: 'dup-a', page: 3, source: 'dup-source', text: duplicated }, {}),
        ...buildChunks({ id: 'dup-b', page: 5, source: 'dup-source', text: duplicated }, {}),
      ],
      onlineChunks: [
        ...buildChunks({ id: 'online-dup', page: 1, source: 'online:pubmed', text: duplicated }, {}),
        ...buildChunks({ id: 'online-only', page: 2, source: 'online:pubmed', text: 'online update: new anti-VEGF agent guidance for recurrence monitoring' }, {}),
      ],
    },
    {},
  );
  assert.equal(result.passages.filter((passage) => passage.text.includes(duplicated)).length, 1);
  assert.equal(new Set(result.passages.map((passage) => passage.text)).size, result.passages.length);
  const online = runEvidencePipeline(
    {
      question: 'online update new anti-VEGF agent guidance monitoring',
      chunks: [],
      onlineChunks: buildChunks({ id: 'online-only', page: 2, source: 'online:pubmed', text: 'online update: new anti-VEGF agent guidance for recurrence monitoring' }, {}),
    },
    {},
  );
  assert.equal(online.citations[0].docId, 'online-only');
  assert.equal(online.citations[0].source, 'online:pubmed');
});

test('runEvidencePipeline caps final citations and orders scores descending', () => {
  const docs = Array.from({ length: DEFAULTS.finalTopK + 4 }, (_, index) => ({
    id: `cap-${index}`,
    page: index + 1,
    source: 'cap-source',
    text: `treat and extend interval criteria stable disease variant ${index} no intraretinal fluid`,
  }));
  const chunks = docs.flatMap((doc) => buildChunks(doc, {}));
  const result = runEvidencePipeline({ question: 'treat and extend interval criteria', chunks }, {});
  assert.equal(result.citations.length, DEFAULTS.finalTopK);
  assert.equal(new Set(result.citations.map((citation) => citation.ref)).size, result.citations.length);
  const scores = result.citations.map((citation) => citation.score);
  assert.ok(scores.every((score) => typeof score === 'number'));
  for (let index = 1; index < scores.length; index += 1) {
    assert.ok(scores[index - 1] >= scores[index], `scores must descend: ${JSON.stringify(scores)}`);
  }
});

test('runEvidencePipeline uses graph facts as decomposition hints within caps', () => {
  const star = {
    nodes: [{ id: 'hub', label: 'neovascular AMD' }, ...Array.from({ length: 10 }, (_, index) => ({ id: `leaf-${index}`, label: `anti-VEGF agent ${index}` }))],
    edges: Array.from({ length: 10 }, (_, index) => ({ from: 'hub', to: `leaf-${index}`, relation: 'treated_by' })),
  };
  const result = runEvidencePipeline(
    { question: 'interval extension criteria', chunks: [], graph: star, seedIds: ['hub'] },
    {},
  );
  assert.equal(result.facts.length, DEFAULTS.maxGraphFacts);
  assert.equal(result.subQueries.length, Math.min(DEFAULTS.maxSubQueries, 1 + result.facts.length));
  assert.equal(result.subQueries[0], 'interval extension criteria');
  assert.ok(result.subQueries.some((subQuery) => subQuery.includes('neovascular AMD treated_by')));
});

test('formatEvidenceContext reports insufficient evidence', () => {
  const text = formatEvidenceContext({ facts: [], citations: [], passages: [] }, {});
  assert.ok(text.includes('No retrieved passages'));
  assert.throws(() => formatEvidenceContext(null, {}), TypeError);
});

test('formatEvidenceContext carries provenance, passage text and graph hints', () => {
  const chunks = buildChunks({ id: 'prompt-doc', page: 121, source: 'AAO-PPP', text: 'extend the treatment interval when OCT shows no intraretinal fluid' }, {});
  const result = runEvidencePipeline(
    {
      question: 'extend the treatment interval no intraretinal fluid',
      chunks,
      graph: { nodes: [{ id: 'amd', label: 'neovascular AMD' }, { id: 'vegf', label: 'anti-VEGF' }], edges: [{ from: 'amd', to: 'vegf', relation: 'treated_by' }] },
      seedIds: ['amd'],
    },
    {},
  );
  const text = formatEvidenceContext(result, {});
  assert.ok(text.includes('[E1]'));
  assert.ok(text.includes('prompt-doc'));
  assert.ok(text.includes('AAO-PPP'));
  assert.ok(text.includes('p.121'));
  assert.ok(text.includes('extend the treatment interval when OCT shows no intraretinal fluid'));
  assert.ok(text.includes('treated_by'));
});

test('apply rejects invalid config', () => {
  const fakeCtx = { systemPrompt: { section() {} } };
  assert.throws(() => apply(fakeCtx, { chunkSize: 10, chunkOverlap: 20 }), RangeError);
  assert.throws(() => apply(fakeCtx, { finalTopK: 50, denseTopK: 10 }), RangeError);
  assert.throws(() => apply(fakeCtx, { reranker: 'nope' }), TypeError);
});

test('apply registers one service and one prompt section, and is idempotent', async () => {
  const host = createHostStub();
  const service = apply(host.ctx, {});
  assert.equal(host.provides(), 1);
  assert.equal(host.services.get(SERVICE_NAME), service);
  assert.equal(host.sections.size, 1);
  const section = host.sections.get(`${SERVICE_NAME}/evidence`);
  assert.equal(section.order, 60);
  assert.equal(section.interpolate, false);

  // Re-applying on the same context must reuse the live service, not duplicate it.
  const again = apply(host.ctx, {});
  assert.equal(again, service);
  assert.equal(host.provides(), 1);
  assert.equal(host.sections.size, 1);

  service.registerDocuments([{ id: 'stub-doc', page: 2, source: 'local', text: 'intraretinal fluid recurrence interval' }]);
  service.setQuestion('intraretinal fluid');
  service.retrieve();
  const assembled = await host.ctx.systemPrompt.assemble({});
  assert.equal(assembled.sections.length, 1);
  assert.ok(assembled.sections[0].text.includes('stub-doc'));

  service.setQuestion('');
  const cleared = await host.ctx.systemPrompt.assemble({});
  assert.ok(cleared.sections[0].text.includes('no question registered'));
  assert.ok(!cleared.sections[0].text.includes('stub-doc'));
  assert.throws(() => service.retrieve(), /question is not set/);
});

test('service state is reset by every mutation and validates its inputs', () => {
  const host = createHostStub();
  const service = apply(host.ctx, {});
  assert.equal(service.registerDocuments([{ id: 'a', text: 'macular fluid recurrence' }]), 1);
  service.setQuestion('macular fluid');
  const first = service.retrieve();
  assert.ok(first.citations.length === 1);
  assert.equal(service.lastResult(), first);

  assert.throws(() => service.setQuestion(42), TypeError);
  assert.throws(() => service.registerDocuments('not-an-array'), TypeError);
  assert.throws(() => service.setGraph({ nodes: {}, edges: [] }, []), TypeError);
  assert.throws(() => service.setGraph(null, 'nope'), TypeError);
  // Rejected inputs must not disturb the existing state.
  assert.deepEqual(service.retrieve(), first);

  assert.equal(service.registerDocuments([]), 0);
  assert.equal(service.lastResult(), null);
  assert.deepEqual(service.retrieve().citations, []);
  assert.deepEqual(service.config.chunkSize, DEFAULTS.chunkSize);
  assert.deepEqual(service.config.finalTopK, DEFAULTS.finalTopK);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context');
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'the real host must expose systemPrompt.assemble');
  assert.equal(typeof ctx.reflect?.get, 'function', 'the real host must expose ctx.reflect.get');

  // The plugin is loaded by the host: read the installed service instead of applying
  // the plugin again (a second apply would register a duplicate service name).
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', 'the installed Entry must provide the amdEvidenceContext service');
  for (const method of ['setQuestion', 'registerDocuments', 'addOnlineChunks', 'setGraph', 'retrieve', 'lastResult']) {
    assert.equal(typeof service[method], 'function', `amdEvidenceContext must expose ${method}()`);
  }
  assert.ok(service.config && typeof service.config === 'object', 'service must expose its effective config');

  const chunkSize = service.config.chunkSize ?? DEFAULTS.chunkSize;
  const overlap = service.config.chunkOverlap ?? DEFAULTS.chunkOverlap;
  const finalTopK = service.config.finalTopK ?? DEFAULTS.finalTopK;
  const maxGraphFacts = service.config.maxGraphFacts ?? DEFAULTS.maxGraphFacts;
  assert.equal(chunkSize, DEFAULTS.chunkSize, 'an Entry loaded without config must run the declared default chunk size');
  assert.equal(overlap, DEFAULTS.chunkOverlap, 'an Entry loaded without config must run the declared default overlap');
  assert.ok(overlap < chunkSize);

  // 1. Recursive chunking keeps size, overlap and provenance.
  const marker = 'RUNTIMEQ';
  const longText = `${'A'.repeat(chunkSize - 20)}|${marker}|${'B'.repeat(chunkSize * 2)}`;
  const registered = service.registerDocuments([{ id: 'runtime-long', page: 12, source: 'runtime-guideline', text: longText }]);
  assert.ok(registered >= 3, `a ${longText.length}-char document must split into several chunks, got ${registered}`);
  service.setGraph(null, []);
  service.addOnlineChunks([]);
  service.setQuestion(marker);
  const first = service.retrieve();
  assert.ok(Array.isArray(first.citations) && Array.isArray(first.passages));
  assert.ok(first.citations.length >= 1, 'a matching query must yield cited passages');
  const texts = [];
  for (let index = 0; index < first.citations.length; index += 1) {
    const citation = first.citations[index];
    const passage = first.passages[index];
    assert.equal(citation.docId, passage.docId, 'citation and passage must stay aligned');
    assert.equal(citation.page, 12, 'chunks must keep page provenance');
    assert.equal(citation.source, 'runtime-guideline', 'chunks must keep source provenance');
    assert.ok(typeof citation.ref === 'string' && citation.ref.length > 0, 'every citation needs a ref');
    assert.ok(passage.text.length <= chunkSize, 'chunk text must respect chunk size');
    texts.push(passage.text);
  }
  assert.ok(texts.some((text) => text.includes(marker)), 'the queried content must be retrieved');
  assert.equal(new Set(first.citations.map((citation) => citation.ref)).size, first.citations.length, 'references must be unique');
  assert.ok(
    texts.some((left) => texts.some((right) => left !== right && right.length >= overlap && left.slice(-overlap) === right.slice(0, overlap))),
    `adjacent chunks must share the configured ${overlap}-character overlap`,
  );
  const repeated = service.retrieve();
  assert.deepEqual(repeated.citations, first.citations, 'retrieval must be deterministic');
  assert.deepEqual(service.lastResult().citations, first.citations, 'lastResult() must expose the retrieval trace');

  // 2. Content dedupe across local and online corpora, then the finalTopK cap.
  const duplicated = 'intraretinal fluid recurrence requires shortening the anti-VEGF interval';
  service.registerDocuments([
    { id: 'dup-a', page: 3, source: 'dup-source', text: duplicated },
    { id: 'dup-b', page: 5, source: 'dup-source', text: duplicated },
  ]);
  service.addOnlineChunks([
    { id: 'online-dup', page: 1, source: 'online:pubmed', text: duplicated },
    { id: 'online-only', page: 2, source: 'online:pubmed', text: 'online update: new anti-VEGF agent guidance for recurrence monitoring' },
  ]);
  service.setQuestion('intraretinal fluid recurrence requires shortening the anti-VEGF interval');
  const deduped = service.retrieve();
  assert.equal(deduped.passages.filter((passage) => passage.text.includes(duplicated)).length, 1, 'identical local and online text must collapse to one passage');
  assert.equal(new Set(deduped.passages.map((passage) => passage.text)).size, deduped.passages.length, 'no two passages may share text');
  service.setQuestion('online update new anti-VEGF agent guidance monitoring');
  const online = service.retrieve();
  assert.ok(online.citations.some((citation) => citation.docId === 'online-only' && citation.source === 'online:pubmed'), 'online evidence must keep its provenance');

  const cappedDocs = Array.from({ length: finalTopK + 4 }, (_, index) => ({
    id: `runtime-cap-${index}`,
    page: index + 1,
    source: 'cap-source',
    text: `treat and extend interval criteria stable disease variant ${index} no intraretinal fluid`,
  }));
  service.registerDocuments(cappedDocs);
  service.addOnlineChunks([]);
  service.setQuestion('treat and extend interval criteria');
  const capped = service.retrieve();
  assert.equal(capped.citations.length, Math.min(finalTopK, cappedDocs.length), `final context must keep the top ${finalTopK} passages, got ${capped.citations.length}`);
  const scores = capped.citations.map((citation) => citation.score);
  assert.ok(scores.every((score) => typeof score === 'number'), 'citations must expose numeric scores');
  for (let index = 1; index < scores.length; index += 1) {
    assert.ok(scores[index - 1] >= scores[index], `citations must be ordered by descending score: ${JSON.stringify(scores)}`);
  }

  // 3. Graph retrieval respects the fact cap and drives decomposition hints.
  const star = {
    nodes: [{ id: 'hub', label: 'neovascular AMD' }, ...Array.from({ length: 10 }, (_, index) => ({ id: `leaf-${index}`, label: `anti-VEGF agent ${index}` }))],
    edges: Array.from({ length: 10 }, (_, index) => ({ from: 'hub', to: `leaf-${index}`, relation: 'treated_by' })),
  };
  service.setGraph(star, ['hub']);
  service.setQuestion('interval extension criteria');
  const starResult = service.retrieve();
  assert.equal(starResult.facts.length, Math.min(maxGraphFacts, 10), `graph facts must be capped at ${maxGraphFacts}`);
  assert.equal(starResult.subQueries[0], 'interval extension criteria', 'the first sub-query must be the original question');
  assert.ok(starResult.subQueries.some((subQuery) => subQuery.includes('neovascular AMD treated_by')), 'graph facts must become decomposition hints');
  let unknownSeedRejected = false;
  try {
    service.setGraph(star, ['not-a-node']);
    service.retrieve();
  } catch (error) {
    unknownSeedRejected = error instanceof TypeError;
  }
  assert.ok(unknownSeedRejected, 'a seed that is not a graph node must be rejected');

  // 4. The dynamic prompt contribution follows the live state and never goes stale.
  service.registerDocuments([{ id: 'runtime-prompt-doc', page: 121, source: 'AAO-PPP', text: 'extend the treatment interval when OCT shows no intraretinal fluid' }]);
  service.setGraph({ nodes: [{ id: 'amd', label: 'neovascular AMD' }, { id: 'vegf', label: 'anti-VEGF' }], edges: [{ from: 'amd', to: 'vegf', relation: 'treated_by' }] }, ['amd']);
  service.setQuestion('extend the treatment interval no intraretinal fluid');
  const promptResult = service.retrieve();
  const readSections = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    return [...(Array.isArray(assembled.sections) ? assembled.sections : []), ...(Array.isArray(assembled.contexts) ? assembled.contexts : [])]
      .filter((entry) => entry && typeof entry.name === 'string' && entry.name.startsWith(SERVICE_NAME))
      .map((entry) => String(entry.text ?? ''))
      .join('\n');
  };
  const filled = await readSections();
  assert.ok(filled.includes('runtime-prompt-doc'), 'assembled prompt must cite the registered document id');
  assert.ok(filled.includes('AAO-PPP'), 'assembled prompt must cite the document source');
  assert.ok(filled.includes(promptResult.citations[0].ref), 'assembled prompt must carry the citation reference');
  assert.ok(filled.includes('extend the treatment interval when OCT shows no intraretinal fluid'), 'assembled prompt must carry the passage text');
  assert.ok(filled.includes('treated_by'), 'assembled prompt must carry the graph fact used for decomposition');
  assert.match(filled, /(?:^|\D)121(?:\D|$)/);

  service.setQuestion('');
  const empty = await readSections();
  assert.ok(empty.trim().length > 0, 'the contribution must stay registered with an explicit empty state');
  assert.ok(empty !== filled, 'clearing the question must change the assembled evidence text');
  assert.ok(!empty.includes('runtime-prompt-doc') && !empty.includes('AAO-PPP'), 'cleared state must not keep stale evidence');
  let noStaleEvidence = false;
  try {
    noStaleEvidence = service.retrieve().citations.length === 0;
  } catch (error) {
    noStaleEvidence = /question/i.test(String(error && error.message));
  }
  assert.ok(noStaleEvidence, 'retrieve() without a question must reject or return no citations');

  // 5. Validation boundaries on the real service.
  assert.throws(() => service.registerDocuments('not-an-array'), TypeError);
  assert.throws(() => service.setQuestion(42), TypeError);
  assert.throws(() => service.setGraph({ nodes: {}, edges: [] }, []), TypeError);

  // Leave the host in a clean state for later checks.
  service.setQuestion('');
  service.registerDocuments([]);
  service.addOnlineChunks([]);
  service.setGraph(null, []);
}