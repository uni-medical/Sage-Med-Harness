// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGraphStore,
  scorePath,
  comparePaths,
  findMechanisticChains,
  computePass1Signals,
  targetGenericity,
  sourceTargetConvergence,
  compoundProfile,
  assembleClaimContext,
  renderContextBlock,
  apply,
  name,
  inject,
} from './index.mjs';

function buildFixture() {
  const store = createGraphStore();
  store.addNode({ id: 'S:Epimedium', type: 'Source', name: 'Epimedium', props: { aliases: ['Yin Yang Huo'] } });
  store.addNode({ id: 'M:impotence', type: 'TraditionalMalady', name: 'impotence', props: { description: 'inability to achieve erection' } });
  store.addNode({ id: 'D:ED', type: 'ModernDisease', name: 'Erectile Dysfunction' });
  store.addNode({ id: 'C:icariin', type: 'ChemicalCompound', name: 'icariin' });
  store.addNode({ id: 'C:quercetin', type: 'ChemicalCompound', name: 'quercetin' });
  store.addNode({ id: 'T:PDE5A', type: 'BiologicalTarget', name: 'PDE5A' });
  store.addNode({ id: 'T:AKR1B1', type: 'BiologicalTarget', name: 'AKR1B1' });
  store.addNode({ id: 'D:diabetes', type: 'ModernDisease', name: 'Diabetes' });

  store.addEdge({ type: 'TREATS_TRADITIONALLY', from: 'S:Epimedium', to: 'M:impotence', evidenceType: 'icd10 exact', rawScores: { evidenceSpan: 'Epimedium opens depression' } });
  store.addEdge({ type: 'MAPS_TO', from: 'M:impotence', to: 'D:ED', evidenceType: 'icd10 exact', rawScores: { role: 'primary', rationale: 'clinical match' } });
  store.addEdge({ type: 'IS_EXTRACTED_FROM', from: 'C:icariin', to: 'S:Epimedium', evidenceType: 'coconut organism canonical' });
  store.addEdge({ type: 'IS_EXTRACTED_FROM', from: 'C:quercetin', to: 'S:Epimedium', evidenceType: 'coconut organism canonical' });
  store.addEdge({ type: 'TARGETS', from: 'C:icariin', to: 'T:PDE5A', evidenceType: 'chembl mechanism', rawScores: { pchembl: 6.2 } });
  store.addEdge({ type: 'TARGETS', from: 'C:quercetin', to: 'T:PDE5A', evidenceType: 'chembl activity weak' });
  store.addEdge({ type: 'TARGETS', from: 'C:quercetin', to: 'T:AKR1B1', evidenceType: 'chembl activity moderate' });
  store.addEdge({ type: 'RELATES_TO', from: 'T:PDE5A', to: 'D:ED', evidenceType: 'ot association strong', rawScores: { otOverall: 0.82 } });
  store.addEdge({ type: 'RELATES_TO', from: 'T:AKR1B1', to: 'D:diabetes', evidenceType: 'ot association weak' });
  store.addEdge({ type: 'KNOWN_TREATS', from: 'C:icariin', to: 'D:ED', evidenceType: 'clinical phase 3', rawScores: { clinicalPhase: 3 } });
  return store;
}

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
});

test('scorePath uses weakest-link bucket and multiplicative score', () => {
  const r = scorePath([
    { tier: 'T1', confidence: 0.8 },
    { tier: 'T3', confidence: 0.5 },
    { tier: 'T2', confidence: 0.9 },
  ]);
  assert.equal(r.bucket, 'T3');
  assert.equal(r.bucketRank, 3);
  assert.ok(Math.abs(r.score - 0.36) < 1e-9);
});

test('scorePath rejects empty and invalid input', () => {
  assert.throws(() => scorePath([]), /non-empty/);
  assert.throws(() => scorePath([{ tier: 'T9', confidence: 0.5 }]), /invalid tier/);
  assert.throws(() => scorePath([{ tier: 'T1', confidence: 'x' }]), /confidence/);
});

test('comparePaths orders by bucket then score descending', () => {
  const a = { bucket: 'T1', score: 0.5 };
  const b = { bucket: 'T2', score: 0.9 };
  const c = { bucket: 'T1', score: 0.7 };
  assert.ok(comparePaths(a, b) < 0);
  assert.ok(comparePaths(c, a) < 0);
  assert.equal(comparePaths(a, a), 0);
});

test('findMechanisticChains returns loop-closing chains sorted', () => {
  const store = buildFixture();
  const chains = findMechanisticChains(store, 'S:Epimedium', 'D:ED');
  assert.equal(chains.length, 2);
  assert.equal(chains[0].compound, 'icariin');
  assert.equal(chains[0].bucket, 'T1');
  assert.equal(chains[1].compound, 'quercetin');
  assert.equal(chains[1].bucket, 'T4');
});

test('findMechanisticChains rejects wrong node types', () => {
  const store = buildFixture();
  assert.throws(() => findMechanisticChains(store, 'D:ED', 'D:ED'), /source node/);
  assert.throws(() => findMechanisticChains(store, 'S:Epimedium', 'S:Epimedium'), /disease node/);
});

test('computePass1Signals counts closures and top bucket', () => {
  const store = buildFixture();
  const s = computePass1Signals(store, 'S:Epimedium', 'M:impotence');
  assert.equal(s.claim.source, 'Epimedium');
  assert.equal(s.claim.mappedDisease, 'Erectile Dysfunction');
  assert.equal(s.pass1.loopClosureCount, 2);
  assert.equal(s.pass1.topBucket, 'T1');
  assert.equal(s.pass1.bucketDistribution.T1, 1);
  assert.equal(s.pass1.bucketDistribution.T4, 1);
});

test('computePass1Signals with no disease mapping yields zero closures', () => {
  const store = createGraphStore();
  store.addNode({ id: 'S:x', type: 'Source', name: 'x' });
  store.addNode({ id: 'M:y', type: 'TraditionalMalady', name: 'y' });
  store.addEdge({ type: 'TREATS_TRADITIONALLY', from: 'S:x', to: 'M:y', evidenceType: 'icd10 exact' });
  const s = computePass1Signals(store, 'S:x', 'M:y');
  assert.equal(s.pass1.loopClosureCount, 0);
  assert.equal(s.pass1.topBucket, null);
});

test('targetGenericity counts distinct diseases', () => {
  const store = buildFixture();
  const g = targetGenericity(store, 'T:PDE5A');
  assert.equal(g.diseaseCount, 1);
  assert.equal(g.generic, false);
});

test('sourceTargetConvergence finds shared targets', () => {
  const store = buildFixture();
  const conv = sourceTargetConvergence(store, 'S:Epimedium');
  assert.equal(conv.length, 1);
  assert.equal(conv[0].target, 'PDE5A');
  assert.equal(conv[0].compoundCount, 2);
});

test('compoundProfile lists known treats and targets', () => {
  const store = buildFixture();
  const p = compoundProfile(store, 'C:icariin');
  assert.equal(p.compound, 'icariin');
  assert.equal(p.knownTreats.length, 1);
  assert.equal(p.knownTreats[0].clinicalPhase, 3);
  assert.equal(p.targets.length, 1);
});

test('assembleClaimContext produces full payload', () => {
  const store = buildFixture();
  const payload = assembleClaimContext(store, 'S:Epimedium', 'M:impotence', { topK: 3 });
  assert.equal(payload.claim.source, 'Epimedium');
  assert.equal(payload.topChains.length, 2);
  assert.ok(payload.sourceTargetConvergence.length >= 1);
  assert.ok(payload.siblingClaims.length === 0);
});

test('renderContextBlock is deterministic and mentions chains', () => {
  const store = buildFixture();
  const payload = assembleClaimContext(store, 'S:Epimedium', 'M:impotence');
  const text = renderContextBlock(payload);
  assert.ok(text.includes('icariin -> PDE5A -> Erectile Dysfunction'));
  assert.ok(text.includes('loop_closures=2'));
  assert.equal(text, renderContextBlock(payload));
});

test('renderContextBlock rejects non-object', () => {
  assert.throws(() => renderContextBlock(null), /payload object/);
});

test('addEdge rejects unknown types and missing endpoints', () => {
  const store = createGraphStore();
  store.addNode({ id: 'S:a', type: 'Source', name: 'a' });
  assert.throws(() => store.addEdge({ type: 'BOGUS', from: 'S:a', to: 'S:a' }), /unknown edge type/);
  assert.throws(() => store.addEdge({ type: 'TARGETS', from: 'S:a', to: 'S:missing', evidenceType: 'chembl mechanism' }), /edge.to not found/);
});

test('addNode rejects unknown node type', () => {
  const store = createGraphStore();
  assert.throws(() => store.addNode({ type: 'Bogus', name: 'x' }), /unknown node type/);
});

test('IS_EXTRACTED_FROM is stored in the Source -> Compound traversal orientation', () => {
  const store = buildFixture();
  // buildFixture writes the provenance orientation Compound -> Source; the store
  // must normalise it so that Source-side traversal sees the edge.
  assert.ok(
    store.outEdges('S:Epimedium', 'IS_EXTRACTED_FROM').some((e) => e.to === 'C:icariin'),
    'provenance-oriented edge must be traversable from the Source',
  );
  assert.equal(store.inEdges('S:Epimedium', 'IS_EXTRACTED_FROM').length, 0);

  store.addNode({ id: 'S:other', type: 'Source', name: 'other' });
  const forward = store.addEdge({ type: 'IS_EXTRACTED_FROM', from: 'S:other', to: 'C:icariin', evidenceType: 'coconut organism canonical' });
  assert.equal(forward.from, 'S:other');
  assert.equal(forward.to, 'C:icariin');
  assert.throws(
    () => store.addEdge({ type: 'IS_EXTRACTED_FROM', from: 'S:other', to: 'M:impotence', evidenceType: 'coconut organism canonical' }),
    /Source and ChemicalCompound/,
  );
});

// ---- runtimeCheck: runs inside a real DSH Profile with the real ctx ----
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx, 'ctx required');
  assert.ok(ctx.systemPrompt, 'ctx.systemPrompt required');
  // The host installs the Entry before probing it and calls this self-test with the
  // two-argument (ctx, assert) contract; `role` belongs to the independent --checks
  // contract and is therefore only asserted when it is actually supplied.
  if (role !== undefined) assert.equal(role, 'contextMemory');

  const store = buildFixture();
  // The Entry is already applied by the host: reuse the live service instead of
  // registering a second, shadowing prompt context.
  const existing = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get('deeprootKgMemoryService') : null;
  let service = existing;
  if (service) {
    for (const node of store.allNodes()) service.store.addNode(node);
    for (const edge of store.allEdges()) service.store.addEdge(edge);
    service.setFocus({ sourceId: 'S:Epimedium', maladyId: 'M:impotence', diseaseId: null, topK: 3 });
    // Provenance edges written Compound -> Source must be traversable from the Source.
    assert.ok(
      service.store.outEdges('S:Epimedium', 'IS_EXTRACTED_FROM').some((e) => e.to === 'C:icariin'),
      'IS_EXTRACTED_FROM must be stored in the Source -> Compound traversal orientation',
    );
  } else {
    service = apply(ctx, {
      nodes: store.allNodes(),
      edges: store.allEdges(),
      sourceId: 'S:Epimedium',
      maladyId: 'M:impotence',
      topK: 3,
    });
  }
  assert.ok(service, 'a real service instance must be available');

  // 1) Real assembled prompt must contain the rendered context block.
  const assembled = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(assembled.contexts) ? assembled.contexts : [];
  const mineAll = contexts.filter((c) => c && c.name === 'deeprootKgMemory:claimContext');
  assert.equal(mineAll.length, 1, 'the plugin must register exactly one claim context');
  const mine = mineAll[0];
  assert.equal(typeof mine.text, 'string');
  assert.ok(mine.text.includes('icariin -> PDE5A -> Erectile Dysfunction'), 'assembled text must contain the top chain');
  assert.ok(mine.text.includes('loop_closures=2'), 'assembled text must contain pass1 loop closure count');

  // 2) Updating focus must be reflected on the next assemble (dynamic context).
  service.setFocus({ sourceId: 'S:Epimedium', maladyId: 'M:impotence', diseaseId: 'D:diabetes', topK: 3 });
  const assembled2 = await ctx.systemPrompt.assemble({});
  const mine2 = (assembled2.contexts || []).find((c) => c && c.name === 'deeprootKgMemory:claimContext');
  assert.ok(mine2, 'context must still be present after focus update');
  assert.ok(mine2.text.includes('disease=Diabetes'), 'updated focus must appear in assembled text');
  assert.ok(mine2.text.includes('loop_closures=1'), 'diabetes focus must recount closures to the quercetin/AKR1B1 chain');
  assert.ok(mine2.text.includes('quercetin -> AKR1B1 -> Diabetes'), 'the diabetes chain must be rendered');
  assert.ok(!mine2.text.includes('icariin -> PDE5A -> Erectile Dysfunction'), 'the previous claim chain must be gone after the focus change');

  // 3) Clearing the focus must be handled without throwing or leaking the old claim.
  service.setFocus({ sourceId: null, maladyId: null, diseaseId: null });
  const assembled3 = await ctx.systemPrompt.assemble({});
  const mine3 = (assembled3.contexts || []).find((c) => c && c.name === 'deeprootKgMemory:claimContext');
  assert.ok(mine3, 'context must remain registered with no focus');
  assert.ok(mine3.text.includes('no claim focus set'), 'missing focus must be reported, not crash');

  // 4) Rejection path: invalid node type must throw.
  assert.throws(() => service.store.addNode({ type: 'Bogus', name: 'x' }), /unknown node type/);

  return { ok: true, entryId: entryId || null };
}
