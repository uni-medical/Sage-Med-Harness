// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  createContextMemoryService,
  __internal,
} from './index.mjs';

const RULES = [
  {
    sourceId: 'NCCN-HCC-2024',
    anchor: 'sec-3.2-table-1',
    version: '2024.1',
    text: 'BCLC stage A single lesion 2 cm with preserved liver function: resection is preferred.',
  },
  {
    sourceId: 'ESMO-BREAST-2023',
    anchor: 'sec-5.1',
    version: '2023.2',
    text: 'Luminal A early breast cancer: breast conserving surgery followed by endocrine therapy.',
  },
  {
    sourceId: 'NCCN-LUNG-2024',
    anchor: 'sec-2.4',
    version: '2024.3',
    text: 'EGFR exon 19 deletion stage IA lung adenocarcinoma: lobectomy with adjuvant osimertinib.',
  },
];

const SERVICE_NAME = `${__internal.PREFIX}Service`;
const SECTION_MARKER = 'EvoMDT context-memory evidence layer';
const HOST_QUERY = 'EGFR exon 19 deletion stage IA lung adenocarcinoma lobectomy with adjuvant osimertinib';

function provenanceOf(item) {
  return `${item.sourceId}|${item.anchor}|${item.version}`;
}

/** 数据：真实宿主上下文；算法：优先经反射层读取已安装服务，退回宿主提供的同名属性。 */
function readInstalledService(ctx) {
  if (ctx.reflect !== null && typeof ctx.reflect === 'object' && typeof ctx.reflect.get === 'function') {
    const provided = ctx.reflect.get(SERVICE_NAME);
    if (provided !== undefined && provided !== null) return provided;
  }
  const attached = ctx[SERVICE_NAME];
  return attached === undefined ? null : attached;
}

function makeFakeSystemPrompt() {
  const sections = [];
  const contexts = [];
  return {
    sections,
    contexts,
    section(entry) {
      sections.push(entry);
    },
    context(entry) {
      contexts.push(entry);
    },
    assemble() {
      return {
        sections: sections.map((s) => ({ name: s.name, order: s.order, text: typeof s.text === 'function' ? s.text() : s.text })),
        contexts: contexts.map((c) => ({ name: c.name, order: c.order, text: typeof c.text === 'function' ? c.text() : c.text })),
        variables: {},
        tools: [],
      };
    },
  };
}

test('exports name, inject and apply', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('tokenize lowercases and splits on non-alphanumerics', () => {
  assert.deepEqual(__internal.tokenize('EGFR exon-19 DELETION'), ['egfr', 'exon', '19', 'deletion']);
  assert.deepEqual(__internal.tokenize('   '), []);
});

test('cosineFromTermVectors returns 1 for identical vectors and 0 for disjoint', () => {
  const a = __internal.termFrequency(['a', 'b', 'a']);
  const b = __internal.termFrequency(['a', 'b', 'a']);
  const c = __internal.termFrequency(['x', 'y']);
  // Identical vectors are exactly parallel, so the value is 1 up to double
  // rounding; disjoint ones share no term and must be exactly 0.
  assert.ok(Math.abs(__internal.cosineFromTermVectors(a, b) - 1) <= 1e-12);
  assert.equal(__internal.cosineFromTermVectors(a, c), 0);
  assert.equal(__internal.cosineFromTermVectors(new Map(), a), 0);
  const partial = __internal.cosineFromTermVectors(__internal.termFrequency(['a', 'b']), __internal.termFrequency(['a']));
  assert.ok(partial > 0 && partial < 1, 'cosine of overlapping but different vectors stays inside (0, 1)');
});

test('normalizeScores divides by max and handles empty/all-zero', () => {
  assert.deepEqual(__internal.normalizeScores([2, 4, 1]), [0.5, 1, 0.25]);
  assert.deepEqual(__internal.normalizeScores([]), []);
  assert.deepEqual(__internal.normalizeScores([0, 0]), [0, 0]);
});

test('hashContent is deterministic and content-sensitive', () => {
  const h1 = __internal.hashContent('abc');
  const h2 = __internal.hashContent('abc');
  const h3 = __internal.hashContent('abd');
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  assert.equal(h1.length, 64);
});

test('validateRule rejects missing fields and mismatched hash', () => {
  assert.throws(() => __internal.validateRule({}, 0), TypeError);
  assert.throws(() => __internal.validateRule({ sourceId: 's', anchor: 'a', version: 'v', text: 't', hash: 'deadbeef' }, 0), RangeError);
  const ok = __internal.validateRule({ sourceId: 's', anchor: 'a', version: 'v', text: 't' }, 0);
  assert.equal(ok.hash.length, 64);
});

test('retrieve ranks the matching rule first and returns provenance triplets', () => {
  const service = createContextMemoryService({ rules: RULES });
  const results = service.search('EGFR exon 19 deletion lobectomy osimertinib');
  assert.ok(results.length > 0);
  assert.equal(results[0].sourceId, 'NCCN-LUNG-2024');
  assert.equal(results[0].anchor, 'sec-2.4');
  assert.equal(results[0].version, '2024.3');
  assert.equal(typeof results[0].hash, 'string');
  assert.equal(results[0].hash.length, 64);
});

test('retrieve deduplicates identical provenance triplets', () => {
  const duplicated = RULES.concat([{ ...RULES[0] }]);
  const service = createContextMemoryService({ rules: duplicated });
  const results = service.search('BCLC stage A resection');
  const keys = results.map((r) => `${r.sourceId}|${r.anchor}|${r.version}`);
  assert.equal(new Set(keys).size, keys.length);
});

test('retrieve respects topK and minScore', () => {
  const service = createContextMemoryService({ rules: RULES });
  const top1 = service.search('breast cancer endocrine therapy', { topK: 1 });
  assert.equal(top1.length, 1);
  const none = service.search('breast cancer endocrine therapy', { minScore: 2 });
  assert.equal(none.length, 0);
});

test('retrieve rejects invalid weights and topK', () => {
  const service = createContextMemoryService({ rules: RULES });
  assert.throws(() => service.search('x', { semanticWeight: -1 }), RangeError);
  assert.throws(() => service.search('x', { semanticWeight: 0, keywordWeight: 0 }), RangeError);
  assert.throws(() => service.search('x', { topK: 0 }), RangeError);
  assert.throws(() => service.search(''), RangeError);
});

test('hybrid scores combine normalised semantic and keyword components with the declared weights', () => {
  const service = createContextMemoryService({ rules: RULES });
  const query = 'lobectomy with adjuvant osimertinib for EGFR exon 19 deletion adenocarcinoma';
  const hybrid = service.search(query);
  assert.ok(hybrid.length >= 2, 'the corpus must return more than one ranked snippet');
  const semanticOnly = new Map(service.search(query, { semanticWeight: 1, keywordWeight: 0 }).map((r) => [provenanceOf(r), r.score]));
  const keywordOnly = new Map(service.search(query, { semanticWeight: 0, keywordWeight: 1 }).map((r) => [provenanceOf(r), r.score]));
  assert.equal(semanticOnly.size, hybrid.length);
  assert.equal(keywordOnly.size, hybrid.length);
  assert.ok(
    [...semanticOnly.keys()].some((key) => Math.abs(semanticOnly.get(key) - keywordOnly.get(key)) > 1e-6),
    'semantic and keyword components must rank the corpus differently, so the blend is observable',
  );
  for (const item of hybrid) {
    const expected = (0.8 * semanticOnly.get(provenanceOf(item)) + 0.2 * keywordOnly.get(provenanceOf(item))) / (0.8 + 0.2);
    assert.ok(
      Math.abs(item.score - expected) < 1e-12,
      `hybrid score for ${provenanceOf(item)} must equal (0.8*S + 0.2*K)/(0.8+0.2)`,
    );
  }
  const replay = service.search(query);
  assert.deepEqual(replay.map(provenanceOf), hybrid.map(provenanceOf));
  assert.deepEqual(replay.map((r) => r.score), hybrid.map((r) => r.score));
});

test('registerRoleOutput validates confidence and evidence', () => {
  const service = createContextMemoryService({ rules: RULES });
  const out = service.registerRoleOutput({
    role: 'diagnostic',
    conclusion: 'HCC BCLC A',
    confidence: 0.8,
    evidence: [{ sourceId: 'NCCN-HCC-2024', anchor: 'sec-3.2-table-1', version: '2024.1' }],
  });
  assert.equal(out.role, 'diagnostic');
  assert.throws(() => service.registerRoleOutput({ role: 'x', conclusion: 'y', confidence: 1.5, evidence: [] }), RangeError);
  assert.throws(() => service.registerRoleOutput({ role: 'x', conclusion: 'y', confidence: 0.5, evidence: 'nope' }), TypeError);
});

test('recordTrace validates conflict type and lists', () => {
  const service = createContextMemoryService({ rules: RULES });
  const entry = service.recordTrace({
    conflictType: 'risk',
    rationale: 'safety-first tiebreak',
    accepted: ['resection'],
    rejected: ['TACE'],
  });
  assert.equal(entry.conflictType, 'risk');
  assert.throws(() => service.recordTrace({ conflictType: 'bogus', rationale: 'r' }), RangeError);
  assert.throws(() => service.recordTrace({ conflictType: 'none', rationale: 'r', accepted: 'x' }), TypeError);
});

test('apply registers prefixed section and context and reflects updates', () => {
  const systemPrompt = makeFakeSystemPrompt();
  const ctx = { systemPrompt, provide() {} };
  const service = apply(ctx, { rules: RULES });
  assert.equal(systemPrompt.sections.length, 1);
  assert.equal(systemPrompt.contexts.length, 1);
  assert.ok(systemPrompt.sections[0].name.startsWith('evomdtContextMemory.'));
  assert.ok(systemPrompt.contexts[0].name.startsWith('evomdtContextMemory.'));
  const before = systemPrompt.assemble();
  assert.ok(before.sections[0].text.includes('No retrieval has been performed'));
  service.search('EGFR exon 19 deletion');
  service.registerRoleOutput({
    role: 'treatment',
    conclusion: 'lobectomy + osimertinib',
    confidence: 0.7,
    evidence: [{ sourceId: 'NCCN-LUNG-2024', anchor: 'sec-2.4', version: '2024.3' }],
  });
  const after = systemPrompt.assemble();
  assert.ok(after.sections[0].text.includes('NCCN-LUNG-2024'));
  assert.ok(after.sections[0].text.includes('lobectomy + osimertinib'));
  assert.ok(after.contexts[0].text.includes('NCCN-LUNG-2024'));
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
});

export async function runtimeCheck(ctx, assert, helpers = {}) {
  assert.ok(ctx !== null && typeof ctx === 'object', 'host ctx is required');
  if (helpers !== null && typeof helpers === 'object' && helpers.role !== undefined) {
    assert.equal(helpers.role, 'contextMemory', 'this Plugin serves the contextMemory role only');
  }
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'host must expose systemPrompt.assemble');
  assert.equal(typeof ctx.reflect.get, 'function', 'host must expose the service reflection layer');

  // The host applies this Plugin once; the check must read the installed service
  // instead of calling apply() again on the live context.
  const service = readInstalledService(ctx);
  assert.ok(service, `host must install ${SERVICE_NAME} while applying this Plugin`);
  for (const method of ['addRules', 'search', 'registerRoleOutput', 'recordTrace', 'snapshot', 'renderSectionText', 'renderContextText', 'ruleCount']) {
    assert.equal(typeof service[method], 'function', `installed service must expose ${method}()`);
  }

  const assembly = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(assembly.sections), 'host assembly must expose prompt sections');
  assert.ok(Array.isArray(assembly.contexts), 'host assembly must expose runtime contexts');
  assert.equal(
    assembly.sections.filter((s) => s.name === __internal.SECTION_NAME).length,
    1,
    'Plugin must register exactly one evidence section on the host prompt',
  );
  assert.equal(
    assembly.contexts.filter((c) => c.name === __internal.CONTEXT_NAME).length,
    1,
    'Plugin must register exactly one trace context on the host prompt',
  );
  const sectionBefore = assembly.sections.find((s) => s.name === __internal.SECTION_NAME);
  const contextBefore = assembly.contexts.find((c) => c.name === __internal.CONTEXT_NAME);
  assert.equal(typeof sectionBefore.text, 'string', 'evidence section must render text');
  assert.equal(typeof contextBefore.text, 'string', 'trace context must render text');
  assert.ok(sectionBefore.text.includes(SECTION_MARKER), 'evidence section must name the context-memory layer');
  assert.equal(sectionBefore.text, service.renderSectionText(), 'registered section must render the live service state');
  assert.equal(contextBefore.text, service.renderContextText(), 'registered context must render the live service state');

  const emptyState = service.snapshot();
  assert.deepEqual(emptyState, JSON.parse(contextBefore.text), 'trace context must serialise the live service state');
  assert.deepEqual(emptyState.rules, [], 'this Plugin declares no knowledge-base rules in its installed configuration');
  assert.equal(emptyState.lastQuery, null, 'no retrieval may run before the first search');
  assert.ok(sectionBefore.text.includes('No retrieval has been performed'), 'section must describe the empty retrieval state');

  const baselineRules = service.ruleCount();
  assert.equal(service.addRules(RULES), RULES.length, 'every fixed rule must enter the knowledge base once');
  assert.equal(service.ruleCount(), baselineRules + RULES.length);
  assert.equal(service.addRules(RULES), 0, 'repeated provenance triplets must not be indexed twice');
  assert.equal(service.ruleCount(), baselineRules + RULES.length, 'the knowledge base must not grow on duplicate ingestion');
  assert.throws(
    () => service.addRules([{ ...RULES[0], hash: 'deadbeef' }]),
    RangeError,
    'a rule whose declared hash disagrees with its content must be rejected',
  );
  assert.equal(service.ruleCount(), baselineRules + RULES.length, 'rejected ingestion must leave the knowledge base unchanged');

  const hybrid = service.search(HOST_QUERY);
  assert.ok(hybrid.length >= 2, 'hybrid retrieval must rank the indexed evidence');
  assert.equal(hybrid[0].sourceId, 'NCCN-LUNG-2024', 'the rule matching the query must rank first');
  assert.equal(hybrid[0].hash.length, 64, 'snippets must carry the sha256 provenance hash');
  const semanticOnly = new Map(service.search(HOST_QUERY, { semanticWeight: 1, keywordWeight: 0 }).map((r) => [provenanceOf(r), r.score]));
  const keywordOnly = new Map(service.search(HOST_QUERY, { semanticWeight: 0, keywordWeight: 1 }).map((r) => [provenanceOf(r), r.score]));
  for (const item of hybrid) {
    const key = provenanceOf(item);
    const expected = (0.8 * semanticOnly.get(key) + 0.2 * keywordOnly.get(key)) / (0.8 + 0.2);
    assert.ok(Math.abs(item.score - expected) < 1e-12, `default hybrid score for ${key} must blend both normalised components`);
  }
  const replay = service.search(HOST_QUERY);
  assert.deepEqual(replay.map(provenanceOf), hybrid.map(provenanceOf), 'retrieval order must be deterministic');
  assert.deepEqual(replay.map((r) => r.score), hybrid.map((r) => r.score), 'retrieval scores must be deterministic');

  assert.equal(service.search(HOST_QUERY, { topK: 1 }).length, 1, 'topK must bound the returned snippets');
  assert.equal(service.search(HOST_QUERY, { minScore: 2 }).length, 0, 'minScore must drop every lower-ranked snippet');
  assert.throws(() => service.search(''), RangeError, 'an empty query must be rejected');
  assert.throws(() => service.search('   '), RangeError, 'a whitespace query must be rejected');
  assert.throws(() => service.search(HOST_QUERY, { semanticWeight: 0, keywordWeight: 0 }), RangeError, 'zero total weight must be rejected');
  assert.throws(() => service.search(HOST_QUERY, { semanticWeight: -1 }), RangeError, 'negative weight must be rejected');
  assert.throws(() => service.search(HOST_QUERY, { topK: 0 }), RangeError, 'topK must be a positive integer');
  assert.throws(() => service.search(HOST_QUERY, { topK: 1.5 }), RangeError, 'fractional topK must be rejected');
  assert.equal(service.snapshot().lastQuery, HOST_QUERY, 'rejected searches must not be recorded as the last query');

  const effective = service.search(HOST_QUERY);
  assert.ok(effective.length > 0);
  const roleOutput = service.registerRoleOutput({
    role: 'coordinator',
    conclusion: 'lobectomy with adjuvant osimertinib after multidisciplinary review',
    confidence: 0.66,
    evidence: [{ sourceId: 'NCCN-LUNG-2024', anchor: 'sec-2.4', version: '2024.3' }],
  });
  assert.equal(roleOutput.role, 'coordinator');
  assert.equal(roleOutput.confidence, 0.66);
  const traceEntry = service.recordTrace({
    conflictType: 'risk',
    rationale: 'safety-first ordering keeps surgical resection ahead of systemic-only therapy',
    accepted: ['lobectomy'],
    rejected: ['systemic-only'],
  });
  assert.equal(traceEntry.conflictType, 'risk');
  assert.throws(() => service.registerRoleOutput({ role: 'bad', conclusion: 'x', confidence: 1.2, evidence: [] }), RangeError);
  assert.throws(() => service.registerRoleOutput({ role: 'bad', conclusion: '', confidence: 0.5, evidence: [] }), RangeError);
  assert.throws(() => service.registerRoleOutput({ role: 'bad', conclusion: 'x', confidence: 0.5, evidence: 'nope' }), TypeError);
  assert.throws(() => service.recordTrace({ conflictType: 'invalid', rationale: 'r' }), RangeError);
  assert.throws(() => service.recordTrace({ conflictType: 'none', rationale: 'r', accepted: 'x' }), TypeError);
  assert.equal(service.snapshot().roles.length, 1, 'rejected role outputs must not be stored');
  assert.equal(service.snapshot().trace.length, 1, 'rejected trace entries must not be stored');

  const updated = await ctx.systemPrompt.assemble({});
  assert.equal(updated.sections.filter((s) => s.name === __internal.SECTION_NAME).length, 1, 'evidence section must stay uniquely registered');
  assert.equal(updated.contexts.filter((c) => c.name === __internal.CONTEXT_NAME).length, 1, 'trace context must stay uniquely registered');
  const sectionAfter = updated.sections.find((s) => s.name === __internal.SECTION_NAME);
  const contextAfter = updated.contexts.find((c) => c.name === __internal.CONTEXT_NAME);
  assert.notEqual(sectionAfter.text, sectionBefore.text, 'evidence section must re-read the updated state');
  assert.notEqual(contextAfter.text, contextBefore.text, 'trace context must re-read the updated state');
  assert.ok(sectionAfter.text.includes(HOST_QUERY), 'the last query must appear in the evidence section');
  assert.ok(sectionAfter.text.includes(effective[0].hash.slice(0, 12)), 'snippet hashes must appear in the evidence section');
  assert.ok(sectionAfter.text.includes(roleOutput.conclusion), 'the role conclusion must appear in the evidence section');
  assert.ok(sectionAfter.text.includes(traceEntry.rationale), 'the trace rationale must appear in the evidence section');

  const stateAfter = JSON.parse(contextAfter.text);
  assert.deepEqual(stateAfter, service.snapshot(), 'trace context must serialise the current service state');
  assert.equal(stateAfter.lastQuery, HOST_QUERY);
  assert.deepEqual(stateAfter.lastResults.map((item) => `${item.sourceId}|${item.anchor}|${item.version}`), effective.map(provenanceOf));
  assert.equal(stateAfter.roles.length, 1);
  assert.equal(stateAfter.roles[0].role, 'coordinator');
  assert.equal(stateAfter.roles[0].confidence, 0.66);
  assert.deepEqual(stateAfter.roles[0].evidence, [{ sourceId: 'NCCN-LUNG-2024', anchor: 'sec-2.4', version: '2024.3' }]);
  assert.equal(stateAfter.trace.length, 1);
  assert.equal(stateAfter.trace[0].conflictType, 'risk');
  assert.deepEqual(stateAfter.trace[0].accepted, ['lobectomy']);
  assert.deepEqual(stateAfter.trace[0].rejected, ['systemic-only']);
}