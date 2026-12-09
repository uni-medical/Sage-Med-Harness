// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  isCitationGrounded,
  gateDraft,
  countCitationViolations,
  checkAgentContract,
  mergeVerifiedFacts,
  indexVerifiedFacts,
} from './index.mjs';

const FACTS = [
  { id: 'f1', sourceLocator: 'note#1', text: 'eGFR 22' },
  { id: 'f2', sourceLocator: 'note#2', text: '6 weeks step therapy' },
  { id: 'f3', sourceLocator: '', text: 'no locator' },
];

const GRAPH = {
  root: 'r',
  nodes: [
    { id: 'r', kind: 'and', children: ['a', 'b'] },
    { id: 'a', kind: 'leaf', predicate: 'egfr_lt_30' },
    { id: 'b', kind: 'leaf', predicate: 'step_therapy_6w' },
  ],
};

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
});

test('isCitationGrounded accepts assertion with resolvable citations', () => {
  assert.equal(isCitationGrounded({ citations: ['f1'] }, FACTS), true);
  assert.equal(isCitationGrounded({ citations: ['f1', 'f2'] }, FACTS), true);
});

test('isCitationGrounded rejects empty, missing, and unresolvable citations', () => {
  assert.equal(isCitationGrounded({ citations: [] }, FACTS), false);
  assert.equal(isCitationGrounded({}, FACTS), false);
  assert.equal(isCitationGrounded(null, FACTS), false);
  assert.equal(isCitationGrounded({ citations: ['missing'] }, FACTS), false);
  assert.equal(isCitationGrounded({ citations: ['f3'] }, FACTS), false);
  assert.equal(isCitationGrounded({ citations: ['f1'] }, []), false);
});

test('gateDraft partitions accepted and rejected assertions', () => {
  const assertions = [
    { id: 'c1', citations: ['f1'] },
    { id: 'c2', citations: [] },
    { id: 'c3', citations: ['nope'] },
    { id: 'c4', citations: ['f2'] },
  ];
  const { accepted, rejected } = gateDraft(assertions, FACTS);
  assert.equal(accepted.length, 2);
  assert.equal(rejected.length, 2);
  assert.deepEqual(accepted.map((a) => a.assertion.id), ['c1', 'c4']);
  assert.equal(accepted[0].citedFacts[0].id, 'f1');
  assert.deepEqual(rejected.map((r) => r.reason).sort(), ['no-citations', 'unresolved-citation']);
});

test('gateDraft handles non-array input', () => {
  const { accepted, rejected } = gateDraft(null, FACTS);
  assert.equal(accepted.length, 0);
  assert.equal(rejected.length, 0);
});

test('countCitationViolations counts ungrounded assertions', () => {
  const assertions = [{ citations: ['f1'] }, { citations: [] }, { citations: ['x'] }];
  assert.equal(countCitationViolations(assertions, FACTS), 2);
  assert.equal(countCitationViolations([], FACTS), 0);
  assert.equal(countCitationViolations(null, FACTS), 0);
});

test('indexVerifiedFacts skips facts without locator or id', () => {
  const index = indexVerifiedFacts(FACTS);
  assert.equal(index.size, 2);
  assert.ok(index.has('f1'));
  assert.ok(!index.has('f3'));
});

test('checkAgentContract accepts a valid policy graph', () => {
  const result = checkAgentContract('policy-graph', GRAPH);
  assert.equal(result.ok, true);
  assert.deepEqual(result.violations, []);
});

test('checkAgentContract rejects cyclic policy graph', () => {
  const cyclic = {
    root: 'r',
    nodes: [
      { id: 'r', kind: 'and', children: ['a'] },
      { id: 'a', kind: 'and', children: ['r'] },
    ],
  };
  const result = checkAgentContract('policy-graph', cyclic);
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => v.code === 'policy-graph/cycle'));
});

test('checkAgentContract rejects leaf without predicate', () => {
  const bad = { root: 'r', nodes: [{ id: 'r', kind: 'leaf', predicate: '' }] };
  const result = checkAgentContract('policy-graph', bad);
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => v.code === 'policy-graph/leaf-missing-predicate'));
});

test('checkAgentContract rejects retrieval fact without source locator', () => {
  const result = checkAgentContract('retrieval', { facts: [{ id: 'f1' }] });
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => v.code === 'retrieval/fact-missing-source-locator'));
});

test('checkAgentContract rejects gap leaf outside policy graph', () => {
  const result = checkAgentContract('gap-analysis', { openLeaves: ['a', 'zzz'] }, { policyGraph: GRAPH });
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => v.code === 'gap-analysis/open-leaf-not-in-graph'));
});

test('checkAgentContract rejects synthesis draft with ungrounded assertion', () => {
  const result = checkAgentContract(
    'synthesis',
    { assertions: [{ citations: ['f1'] }, { citations: [] }] },
    { verifiedFacts: FACTS },
  );
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => v.code === 'synthesis/citation-grounding-violation'));
});

test('checkAgentContract rejects critic that hides or invents obligations', () => {
  const gapAnalysis = { openLeaves: ['a', 'b'] };
  const hidden = checkAgentContract('critic', { weaknesses: ['a'] }, { gapAnalysis });
  assert.equal(hidden.ok, false);
  assert.ok(hidden.violations.some((v) => v.code === 'critic/hidden-open-obligation'));
  const unsound = checkAgentContract('critic', { weaknesses: ['a', 'b', 'c'] }, { gapAnalysis });
  assert.equal(unsound.ok, false);
  assert.ok(unsound.violations.some((v) => v.code === 'critic/unsound-contest'));
  const sound = checkAgentContract('critic', { weaknesses: ['a', 'b'] }, { gapAnalysis });
  assert.equal(sound.ok, true);
});

test('checkAgentContract rejects unknown role', () => {
  const result = checkAgentContract('nope', {});
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => v.code === 'contract/unknown-role'));
});

test('mergeVerifiedFacts is append-only and deduplicates by id', () => {
  const merged = mergeVerifiedFacts([{ id: 'f1', sourceLocator: 'a' }], [
    { id: 'f1', sourceLocator: 'b' },
    { id: 'f2', sourceLocator: 'c' },
    { id: 'f3', sourceLocator: '' },
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].sourceLocator, 'a');
  assert.equal(merged[1].id, 'f2');
});

test('isCitationGrounded rejects blank citation ids and blank fact ids', () => {
  assert.equal(isCitationGrounded({ citations: [' '] }, FACTS), false);
  assert.equal(isCitationGrounded({ citations: ['f1'] }, [{ id: 'f1', sourceLocator: '' }]), false);
  assert.equal(isCitationGrounded({ citations: ['f1'] }, [{ id: ' ', sourceLocator: 'note#1' }]), false);
  assert.equal(isCitationGrounded({ citations: 'f1' }, FACTS), false);
});

test('gateDraft drops every assertion when no verified facts are available', () => {
  const assertions = [
    { id: 'c1', citations: ['f1'] },
    { id: 'c2', citations: ['f2'] },
    { id: 'c3', citations: ['nope'] },
  ];
  const { accepted, rejected } = gateDraft(assertions, []);
  assert.equal(accepted.length, 0);
  assert.equal(rejected.length, 3);
  const empty = gateDraft([], FACTS);
  assert.equal(empty.accepted.length, 0);
  assert.equal(empty.rejected.length, 0);
});

test('gateDraft accepted entries only carry facts with source locators', () => {
  const { accepted } = gateDraft([{ id: 'c1', citations: ['f1', 'f2'] }], FACTS);
  assert.equal(accepted.length, 1);
  assert.deepEqual(accepted[0].citedFacts.map((f) => f.id), ['f1', 'f2']);
  for (const fact of accepted[0].citedFacts) {
    assert.ok(typeof fact.sourceLocator === 'string' && fact.sourceLocator.trim().length > 0);
  }
});

test('checkAgentContract returns structured violations without throwing on malformed artifacts', () => {
  const cases = [
    ['policy-graph', null, {}],
    ['retrieval', {}, {}],
    ['gap-analysis', { openLeaves: 'x' }, { policyGraph: GRAPH }],
    ['synthesis', { assertions: 'x' }, {}],
    ['critic', { weaknesses: 'x' }, { gapAnalysis: { openLeaves: ['a'] } }],
    [undefined, {}, {}],
    ['no-such-role', {}, {}],
  ];
  for (const [roleName, artifact, context] of cases) {
    const result = checkAgentContract(roleName, artifact, context);
    assert.equal(result.ok, false);
    assert.ok(Array.isArray(result.violations) && result.violations.length > 0);
    for (const v of result.violations) {
      assert.ok(typeof v.code === 'string' && v.code.trim().length > 0);
      assert.ok(typeof v.detail === 'string' && v.detail.trim().length > 0);
    }
  }
});

test('checkAgentContract accepts retrieval facts that all carry source locators', () => {
  assert.equal(checkAgentContract('retrieval', { facts: [{ id: 'f1', sourceLocator: 'chart#1' }] }).ok, true);
  assert.equal(checkAgentContract('gap-analysis', { openLeaves: ['a'] }, { policyGraph: GRAPH }).ok, true);
  assert.equal(
    checkAgentContract('synthesis', { assertions: [{ citations: ['f1'] }] }, { verifiedFacts: FACTS }).ok,
    true,
  );
});

// Host self-check contract: the native profile runner calls this with the live
// host ctx and assert only. Optional admission metadata (entryId/role) is
// validated when supplied; the independent check enforces role/entryId itself.
export async function runtimeCheck(ctx, assert, options = {}) {
  const { entryId, role } = options || {};
  if (role !== undefined) assert.equal(role, 'permissions');
  if (entryId !== undefined) assert.ok(entryId, 'entryId must be a non-empty string when supplied');

  const reflect = ctx && ctx.reflect;
  assert.ok(reflect && typeof reflect.get === 'function', 'ctx.reflect.get must be available');
  const service = reflect.get('agvfCitationGate');
  assert.ok(service, 'agvfCitationGate service must be provided by the plugin');
  for (const method of ['isCitationGrounded', 'gateDraft', 'checkAgentContract']) {
    assert.equal(typeof service[method], 'function', 'service.' + method + ' must be a function');
  }

  const facts = [
    { id: 'fact-1', sourceLocator: 'chart#p1' },
    { id: 'fact-2', sourceLocator: 'chart#p2' },
  ];

  assert.equal(service.isCitationGrounded({ citations: ['fact-1'] }, facts), true);
  assert.equal(service.isCitationGrounded({ citations: [] }, facts), false);
  assert.equal(service.isCitationGrounded({ citations: ['absent'] }, facts), false);

  const gated = service.gateDraft(
    [
      { id: 'ok', citations: ['fact-1', 'fact-2'] },
      { id: 'bad', citations: ['absent'] },
    ],
    facts,
  );
  assert.equal(gated.accepted.length, 1);
  assert.equal(gated.rejected.length, 1);
  assert.equal(gated.accepted[0].assertion.id, 'ok');

  const graph = {
    root: 'root',
    nodes: [
      { id: 'root', kind: 'and', children: ['leaf-a'] },
      { id: 'leaf-a', kind: 'leaf', predicate: 'egfr_lt_30' },
    ],
  };
  assert.equal(service.checkAgentContract('policy-graph', graph).ok, true);
  assert.equal(
    service.checkAgentContract('policy-graph', { root: 'root', nodes: [{ id: 'root', kind: 'and', children: ['root'] }] }).ok,
    false,
  );

  const gap = { openLeaves: ['leaf-a'] };
  assert.equal(service.checkAgentContract('gap-analysis', gap, { policyGraph: graph }).ok, true);
  assert.equal(
    service.checkAgentContract('gap-analysis', { openLeaves: ['not-a-leaf'] }, { policyGraph: graph }).ok,
    false,
  );

  assert.equal(
    service.checkAgentContract('synthesis', { assertions: [{ citations: ['fact-1'] }] }, { verifiedFacts: facts }).ok,
    true,
  );
  assert.equal(
    service.checkAgentContract('synthesis', { assertions: [{ citations: [] }] }, { verifiedFacts: facts }).ok,
    false,
  );

  assert.equal(service.checkAgentContract('critic', { weaknesses: ['leaf-a'] }, { gapAnalysis: gap }).ok, true);
  assert.equal(service.checkAgentContract('critic', { weaknesses: [] }, { gapAnalysis: gap }).ok, false);

  // Blank citations and empty verified-fact sets must never ground an assertion.
  assert.equal(service.isCitationGrounded({ citations: [' '] }, facts), false);
  const nothingGated = service.gateDraft([{ id: 'x', citations: ['fact-1'] }], []);
  assert.equal(nothingGated.accepted.length, 0);
  assert.equal(nothingGated.rejected.length, 1);

  // Malformed artifacts and unknown roles are reported, not thrown.
  for (const [roleName, artifact, context] of [
    ['policy-graph', null, {}],
    ['retrieval', {}, {}],
    ['synthesis', { assertions: 'x' }, {}],
    ['no-such-role', {}, {}],
  ]) {
    const result = service.checkAgentContract(roleName, artifact, context);
    assert.equal(result.ok, false);
    assert.ok(Array.isArray(result.violations) && result.violations.length > 0);
  }

  const merged = service.mergeVerifiedFacts([{ id: 'fact-1', sourceLocator: 'chart#p1' }], [
    { id: 'fact-2', sourceLocator: 'chart#p2' },
  ]);
  assert.equal(merged.length, 2);

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'native session must be created');
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
}
