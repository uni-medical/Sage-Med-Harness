// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizePolicyGraph,
  evaluatePolicyGraph,
  createDossier,
  apply,
  name,
  inject,
} from './index.mjs';

const GRAPH = {
  root: 'r',
  nodes: {
    r: { kind: 'and', children: ['a', 'b'] },
    a: { kind: 'leaf', predicate: 'egfr_low' },
    b: { kind: 'or', children: ['c', 'd'] },
    c: { kind: 'leaf', predicate: 'step_therapy' },
    d: { kind: 'leaf', predicate: 'contraindication' },
  },
};

const SECTION_NAME = 'dossier-memory:state';
const CONTEXT_NAME = 'dossier-memory:context';

test('plugin exports name and inject', () => {
  assert.equal(name, 'dossier-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizePolicyGraph rejects cycles', () => {
  assert.throws(
    () => normalizePolicyGraph({ root: 'x', nodes: { x: { kind: 'not', children: ['x'] } } }),
    /cycle/,
  );
});

test('normalizePolicyGraph rejects unknown child', () => {
  assert.throws(
    () => normalizePolicyGraph({ root: 'r', nodes: { r: { kind: 'and', children: ['missing'] } } }),
    /unknown child/,
  );
});

test('evaluatePolicyGraph: unsatisfied root with open leaves', () => {
  const g = normalizePolicyGraph(GRAPH);
  const res = evaluatePolicyGraph(g, new Set(['egfr_low']));
  assert.equal(res.satisfied, false);
  assert.deepEqual(res.openLeaves, ['c', 'd']);
});

test('evaluatePolicyGraph: satisfied via or-branch', () => {
  const g = normalizePolicyGraph(GRAPH);
  const res = evaluatePolicyGraph(g, new Set(['egfr_low', 'contraindication']));
  assert.equal(res.satisfied, true);
  assert.deepEqual(res.openLeaves, ['c']);
});

test('evaluatePolicyGraph: not-node inverts', () => {
  const g = normalizePolicyGraph({
    root: 'r',
    nodes: { r: { kind: 'not', children: ['a'] }, a: { kind: 'leaf', predicate: 'p' } },
  });
  assert.equal(evaluatePolicyGraph(g, new Set()).satisfied, true);
  assert.equal(evaluatePolicyGraph(g, new Set(['p'])).satisfied, false);
});

test('dossier: append-only facts reject duplicates', () => {
  const d = createDossier();
  d.addFact({ id: 'f1', predicate: 'egfr_low', sourceLocator: 'lab:1' });
  assert.throws(
    () => d.addFact({ id: 'f1', predicate: 'egfr_low', sourceLocator: 'lab:2' }),
    /append-only/,
  );
});

test('dossier: fact requires source locator', () => {
  const d = createDossier();
  assert.throws(() => d.addFact({ id: 'f1', predicate: 'p' }), /sourceLocator/);
});

test('dossier: citation gate rejects ungrounded assertion', () => {
  const d = createDossier();
  assert.throws(
    () => d.addAssertion({ id: 'a1', text: 'claim', citations: ['nope'] }),
    /not a verified fact/,
  );
});

test('dossier: citation gate rejects empty citations', () => {
  const d = createDossier();
  assert.throws(
    () => d.addAssertion({ id: 'a1', text: 'claim', citations: [] }),
    /no citations/,
  );
});

test('dossier: grounded assertion accepted and versioned', () => {
  const d = createDossier();
  d.addFact({ id: 'f1', predicate: 'egfr_low', sourceLocator: 'lab:1' });
  const v0 = d.version;
  d.addAssertion({ id: 'a1', text: 'claim', citations: ['f1'] });
  assert.ok(d.version > v0);
  assert.equal(d.listAssertions().length, 1);
});

test('dossier: render materializes each fact id once and cites support positionally', () => {
  const d = createDossier();
  d.setPolicyGraph(GRAPH);
  d.addFact({ id: 'f1', predicate: 'egfr_low', sourceLocator: 'lab:1' });
  d.addAssertion({ id: 'a1', text: 'claim', citations: ['f1'] });
  const text = d.render();
  assert.equal((text.match(/f1/g) || []).length, 1);
  assert.match(text, /- assertion a1 cites fact#1/);
  assert.ok(d.snapshot().assertions[0].citations.includes('f1'));
});

test('dossier: policy graph is fixed once set', () => {
  const d = createDossier();
  d.setPolicyGraph(GRAPH);
  assert.throws(() => d.setPolicyGraph(GRAPH), /fixed/);
});

test('dossier: open obligations track evidence', () => {
  const d = createDossier();
  d.setPolicyGraph(GRAPH);
  assert.deepEqual(d.openObligations(), ['a', 'c', 'd']);
  d.addFact({ id: 'f1', predicate: 'egfr_low', sourceLocator: 'lab:1' });
  assert.deepEqual(d.openObligations(), ['c', 'd']);
  d.addFact({ id: 'f2', predicate: 'step_therapy', sourceLocator: 'note:2' });
  assert.equal(d.isPolicySatisfied(), true);
  assert.deepEqual(d.openObligations(), ['d']);
});

test('dossier: targetedQueries rejects satisfied obligation', () => {
  const d = createDossier();
  d.setPolicyGraph(GRAPH);
  d.addFact({ id: 'f1', predicate: 'egfr_low', sourceLocator: 'lab:1' });
  assert.throws(() => d.targetedQueries(['a']), /already satisfied/);
});

test('dossier: targetedQueries rejects non-leaf', () => {
  const d = createDossier();
  d.setPolicyGraph(GRAPH);
  assert.throws(() => d.targetedQueries(['r']), /not a leaf/);
});

test('dossier: targetedQueries returns predicate for open leaf', () => {
  const d = createDossier();
  d.setPolicyGraph(GRAPH);
  const q = d.targetedQueries(['c']);
  assert.deepEqual(q, [{ obligation: 'c', predicate: 'step_therapy' }]);
});

test('dossier: trace records rounds with open obligations', () => {
  const d = createDossier();
  d.setPolicyGraph(GRAPH);
  d.recordRound('retrieval', 'added 1 fact');
  const t = d.getTrace();
  assert.equal(t.length, 2);
  assert.equal(t[1].agent, 'retrieval');
  assert.deepEqual(t[1].openObligations, ['a', 'c', 'd']);
});

test('dossier: capacity limits enforced', () => {
  const d = createDossier({ maxFacts: 1 });
  d.addFact({ id: 'f1', predicate: 'p', sourceLocator: 's' });
  assert.throws(() => d.addFact({ id: 'f2', predicate: 'p', sourceLocator: 's' }), /capacity/);
});

test('apply registers prefixed prompt section and context', () => {
  const sections = [];
  const contexts = [];
  const provided = {};
  const ctx = {
    provide: (k, v) => { provided[k] = v; },
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
  };
  const svc = apply(ctx, { policyGraph: GRAPH });
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, SECTION_NAME);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, CONTEXT_NAME);
  assert.ok(provided.dossierMemory);
  svc.dossier.addFact({ id: 'f1', predicate: 'egfr_low', sourceLocator: 'lab:1' });
  const text = sections[0].text();
  assert.match(text, /fact f1/);
  assert.match(text, /open obligations: c,d/);
  const contextText = contexts[0].text();
  assert.match(contextText, /^dossier v\d+; open obligations: c,d$/);
});

/**
 * Helpers for the in-profile runtime check. They only use public host state and
 * the installed service; no mock ctx is constructed.
 */
function findContribution(assembled, key, contributionName) {
  const list = assembled && Array.isArray(assembled[key]) ? assembled[key] : [];
  return list.find((item) => item && item.name === contributionName) || null;
}

function countOccurrences(haystack, needle) {
  if (typeof haystack !== 'string' || !needle) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function countExactLine(text, expected) {
  return String(text)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line) => line === expected).length;
}

function obligationLine(open) {
  const list = Array.isArray(open) && open.length > 0 ? open.join(',') : 'none';
  return `open obligations: ${list}`;
}

function leafPredicates(graph) {
  const used = new Set();
  if (graph && graph.nodes && typeof graph.nodes === 'object') {
    for (const id of Object.keys(graph.nodes)) {
      const node = graph.nodes[id];
      if (node && node.kind === 'leaf' && typeof node.predicate === 'string') used.add(node.predicate);
    }
  }
  return used;
}

function unusedPredicate(graph) {
  const used = leafPredicates(graph);
  let index = 0;
  while (used.has(`selfcheck_probe_${index}`)) index += 1;
  return `selfcheck_probe_${index}`;
}

function uniqueFactId(dossier) {
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  let id = `selfcheck-fact-${stamp}`;
  while (typeof dossier.hasFact === 'function' && dossier.hasFact(id)) {
    id = `selfcheck-fact-${stamp}-${Math.random().toString(36).slice(2, 6)}`;
  }
  return id;
}

/**
 * Runtime check executed inside a real DSH profile. The host has already
 * installed this plugin, so the check reads the registered service through
 * ctx.reflect.get and never calls apply() a second time (that would re-register
 * the `dossierMemory` service). Shared episode state is only mutated through
 * append-only operations that leave obligation semantics intact; draft-assertion
 * admission is exercised on a private dossier so the shared draft is untouched.
 */
export async function runtimeCheck(ctx, assertFn) {
  const check = assertFn || assert;

  check.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real DSH ctx');
  check.ok(
    ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'real ctx.systemPrompt.assemble is required',
  );
  check.ok(
    ctx.reflect && typeof ctx.reflect.get === 'function',
    'real ctx.reflect.get is required to read the installed service',
  );

  let service;
  try {
    service = ctx.reflect.get('dossierMemory');
  } catch {
    service = undefined;
  }
  check.ok(
    service && service.dossier,
    'the host must expose the installed dossierMemory service (plugin registration failed or the service was renamed)',
  );
  const dossier = service.dossier;
  check.equal(typeof service.render, 'function', 'the registered service must expose render()');
  check.equal(typeof service.snapshot, 'function', 'the registered service must expose snapshot()');
  check.equal(typeof dossier.addFact, 'function', 'dossier must expose addFact');
  check.equal(typeof dossier.addAssertion, 'function', 'dossier must expose addAssertion');
  check.equal(typeof dossier.openObligations, 'function', 'dossier must expose openObligations');
  check.equal(typeof dossier.targetedQueries, 'function', 'dossier must expose targetedQueries');
  check.equal(typeof dossier.snapshot, 'function', 'dossier must expose snapshot');
  check.equal(typeof dossier.render, 'function', 'dossier must expose render');

  // The episode graph is set once (Assumption 1); reuse it if the profile
  // already fixed one, otherwise install the reference graph.
  const initial = dossier.snapshot();
  if (!initial.policyGraph) dossier.setPolicyGraph(GRAPH);
  const episode = dossier.snapshot();
  check.ok(
    episode.policyGraph && episode.policyGraph.nodes && episode.policyGraph.nodes[episode.policyGraph.root],
    'the episode policy graph must be fixed in dossier state',
  );
  check.ok(
    Number.isInteger(episode.version) && episode.version > 0,
    'the dossier must expose a positive integer version',
  );

  // 1. Real host assembly before any mutation: plugin-prefixed section + context.
  const pre = await ctx.systemPrompt.assemble({});
  const preSection = findContribution(pre, 'sections', SECTION_NAME);
  const preContext = findContribution(pre, 'contexts', CONTEXT_NAME);
  check.ok(preSection && typeof preSection.text === 'string', `assembled prompt must contain section ${SECTION_NAME}`);
  check.ok(preContext && typeof preContext.text === 'string', `assembled prompt must contain context ${CONTEXT_NAME}`);
  check.ok(
    preSection.text.includes(`dossier version: ${episode.version}`),
    'assembled section must render the current dossier version',
  );
  check.ok(
    preContext.text.includes(`dossier v${episode.version}`),
    'assembled runtime context must render the current dossier version',
  );
  check.ok(
    preSection.text.includes('open obligations:'),
    'assembled section must render the unmet predicate obligations',
  );

  // 2. Append-only evidence through the installed service: a probe fact whose
  //    predicate matches no leaf must persist and bump the version without
  //    fabricating obligation satisfaction.
  const probePredicate = unusedPredicate(episode.policyGraph);
  const probeFact = {
    id: uniqueFactId(dossier),
    predicate: probePredicate,
    sourceLocator: 'selfcheck:probe',
    text: 'runtime self-check probe fact',
  };
  dossier.addFact(probeFact);
  const afterFact = dossier.snapshot();
  check.ok(afterFact.version > episode.version, 'appending a verified fact must bump the dossier version');
  check.ok(
    afterFact.facts.some((f) => f.id === probeFact.id && f.sourceLocator === 'selfcheck:probe'),
    'appended fact must persist in the shared evidence store with its source locator',
  );
  check.deepEqual(
    [...afterFact.openObligations],
    [...episode.openObligations],
    'an unmatched predicate must not fabricate obligation satisfaction',
  );
  check.ok(service.render().includes(probeFact.id), 'render() must materialize the shared dossier state');
  check.ok(
    countExactLine(service.render(), obligationLine(afterFact.openObligations)) === 1,
    'render() must state the current unmet obligation set exactly once',
  );

  // 3. Write-path gates on the installed service: rejected writes must leave
  //    version, evidence, and draft state untouched.
  const versionBeforeRejects = afterFact.version;
  assertRejects(check, () => dossier.addFact({ ...probeFact, sourceLocator: 'selfcheck:dup' }), /append-only/);
  assertRejects(
    check,
    () => dossier.addAssertion({ id: 'selfcheck-assert-bad', text: 'unsupported claim', citations: ['selfcheck-missing-fact'] }),
    /not a verified fact/,
  );
  assertRejects(
    check,
    () => dossier.addAssertion({ id: 'selfcheck-assert-empty', text: 'unsupported claim', citations: [] }),
    /no citations/,
  );
  check.ok(
    dossier.snapshot().version === versionBeforeRejects,
    'rejected duplicate evidence and rejected ungrounded assertions must not bump the version',
  );
  check.ok(
    dossier.snapshot().facts.length === afterFact.facts.length,
    'a rejected duplicate fact must not change the evidence set',
  );
  check.ok(
    dossier.snapshot().assertions.length === afterFact.assertions.length,
    'rejected ungrounded assertions must not enter shared draft state',
  );

  // 4. Graph fixity and targeted retrieval read from the live episode state.
  assertRejects(check, () => dossier.setPolicyGraph(GRAPH), /fixed/);
  check.ok(
    dossier.snapshot().version === versionBeforeRejects,
    'a rejected graph replacement must not bump the version',
  );
  const open = afterFact.openObligations;
  if (open.length > 0) {
    const queries = dossier.targetedQueries([open[0]]);
    check.ok(
      Array.isArray(queries) && queries.length === 1 && queries[0].obligation === open[0],
      'targetedQueries must turn an open leaf obligation into exactly one retrieval query',
    );
    check.ok(
      typeof queries[0].predicate === 'string' && queries[0].predicate.length > 0,
      'targeted retrieval query must carry the predicate key of the open obligation',
    );
  }

  // 5. Live re-assembly: the fact appended through the installed service is
  //    visible now and was absent from the earlier assembly.
  const post = await ctx.systemPrompt.assemble({});
  const postSection = findContribution(post, 'sections', SECTION_NAME);
  const postContext = findContribution(post, 'contexts', CONTEXT_NAME);
  check.ok(postSection && typeof postSection.text === 'string', 'plugin section must remain registered across assemblies');
  check.ok(postContext && typeof postContext.text === 'string', 'plugin context must remain registered across assemblies');
  check.ok(
    !preSection.text.includes(probeFact.id) && !preContext.text.includes(probeFact.id),
    'pre-mutation assembly must not contain the later appended fact',
  );
  check.equal(
    countOccurrences(postSection.text, probeFact.id),
    1,
    'the appended fact must appear exactly once in the assembled section',
  );
  check.ok(
    postSection.text.includes(`dossier version: ${afterFact.version}`),
    'assembled section must render the post-mutation version',
  );
  check.ok(
    postContext.text.includes(`dossier v${afterFact.version}`),
    'assembled runtime context must render the post-mutation version',
  );
  check.equal(
    countExactLine(postSection.text, obligationLine(afterFact.openObligations)),
    1,
    'assembled section must state the current unmet obligation set exactly once',
  );

  // 6. Deterministic dossier semantics on a private instance: predicate
  //    anchoring, the citation gate's admission path, and the round trace.
  const probe = createDossier();
  probe.setPolicyGraph(GRAPH);
  check.deepEqual(probe.openObligations(), ['a', 'c', 'd']);
  probe.addFact({ id: 'sc-f1', predicate: 'egfr_low', sourceLocator: 'selfcheck:lab-1' });
  check.deepEqual(probe.openObligations(), ['c', 'd']);
  assertRejects(
    check,
    () => probe.targetedQueries(['a']),
    /already satisfied/,
  );
  assertRejects(
    check,
    () => probe.targetedQueries(['r']),
    /not a leaf/,
  );
  const probeVersion = probe.version;
  probe.addAssertion({ id: 'sc-a1', text: 'anchored by sc-f1', citations: ['sc-f1'] });
  check.ok(probe.version > probeVersion, 'an admitted grounded assertion must bump the version');
  check.ok(
    probe.listAssertions().length === 1 && probe.listAssertions()[0].citations.includes('sc-f1'),
    'grounded assertion must be recorded with its verified citation set',
  );
  const versionBeforeRegraph = probe.version;
  assertRejects(check, () => probe.setPolicyGraph(GRAPH), /fixed/);
  check.equal(probe.version, versionBeforeRegraph, 'a rejected graph replacement must not bump the version');
  probe.recordRound('retrieval', 'probe round');
  const trace = probe.getTrace();
  check.ok(
    trace.length >= 2 && trace[trace.length - 1].agent === 'retrieval',
    'the append-only trace must record the round agent',
  );
  check.deepEqual(trace[trace.length - 1].openObligations, ['c', 'd']);
  const probeRender = probe.render();
  check.equal(
    countOccurrences(probeRender, 'sc-f1'),
    1,
    'each verified fact id must be materialized exactly once in the rendered dossier',
  );
  check.ok(
    probeRender.includes('- assertion sc-a1 cites fact#1'),
    'rendered assertions must cite their support set positionally',
  );
  check.ok(
    probe.snapshot().assertions[0].citations.includes('sc-f1'),
    'the canonical citation ids must stay in dossier state',
  );
  check.equal(evaluatePolicyGraph(normalizePolicyGraph(GRAPH), new Set(['egfr_low', 'contraindication'])).satisfied, true);
}

function assertRejects(check, fn, pattern) {
  let error = null;
  let threw = false;
  try {
    fn();
  } catch (err) {
    threw = true;
    error = err;
  }
  check.ok(threw, 'expected the dossier write path to reject the operation');
  check.ok(error instanceof Error, 'rejection must carry an Error');
  if (pattern) check.match(error.message, pattern);
  return error;
}