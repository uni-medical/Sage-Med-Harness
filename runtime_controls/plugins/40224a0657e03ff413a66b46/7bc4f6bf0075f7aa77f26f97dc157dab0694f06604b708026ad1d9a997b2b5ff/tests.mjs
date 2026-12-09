// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  rvqEncode,
  groupLevelCodes,
  balancedRetrieve,
  buildFewShotPrompt,
  parseDecision,
  buildDeterministicCodebooks,
  summarizeMemoryState,
  apply,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'vc-rvq-context-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('rvqEncode selects nearest entries and reduces residual', () => {
  const books = [
    [[1, 0], [0, 1]],
    [[0.5, 0], [0, 0.5]],
  ];
  const out = rvqEncode([1.4, 0.2], books);
  assert.deepEqual(out.codes, [0, 0]);
  assert.ok(out.residualNorm < 0.5);
  assert.ok(out.reconstructionNorm > 1);
});

test('rvqEncode subtracts each level residual and rebuilds from the chosen codes', () => {
  const books = [
    [[1, 0], [0, 1]],
    [[0.5, 0], [0, 0.5]],
    [[0.25, 0], [0, 0.25]],
  ];
  const out = rvqEncode([1.4, 0.2], books);
  assert.deepEqual(out.codes, [0, 0, 1]);
  assert.ok(Math.abs(out.residualNorm - Math.sqrt(0.0125)) < 1e-9);
  assert.ok(Math.abs(out.reconstructionNorm - Math.sqrt(1.5 * 1.5 + 0.25 * 0.25)) < 1e-9);
});

test('rvqEncode rejects malformed input', () => {
  assert.throws(() => rvqEncode([], [[[1]]]), TypeError);
  assert.throws(() => rvqEncode([1, 2], []), TypeError);
  assert.throws(() => rvqEncode([1, 2], [[[1]]]), TypeError);
  assert.throws(() => rvqEncode([1, NaN], [[[1, 1]]]), TypeError);
});

test('groupLevelCodes majority vote with support', () => {
  const out = groupLevelCodes([[1, 2], [1, 3], [0, 2]]);
  assert.deepEqual(out.codes, [1, 2]);
  assert.deepEqual(out.support, [2 / 3, 2 / 3]);
});

test('groupLevelCodes keeps code order and majority code for a 2:1 mix', () => {
  const out = groupLevelCodes([
    [4, 1, 0, 0, 0, 0, 0, 0],
    [4, 1, 0, 0, 0, 0, 0, 0],
    [4, 2, 0, 0, 0, 0, 0, 0],
  ]);
  assert.equal(out.codes[0], 4);
  assert.equal(out.codes[1], 1);
  assert.ok(Math.abs(out.support[1] - 2 / 3) < 1e-9);
});

test('groupLevelCodes rejects ragged tuples', () => {
  assert.throws(() => groupLevelCodes([[1, 2], [1]]), TypeError);
  assert.throws(() => groupLevelCodes([]), TypeError);
  assert.throws(() => groupLevelCodes([[-1]]), TypeError);
});

test('balancedRetrieve enforces minority representation', () => {
  const query = [1, 0];
  const candidates = [
    { name: 'a', label: 'BETTER', vector: [1, 0] },
    { name: 'b', label: 'BETTER', vector: [0.9, 0.1] },
    { name: 'c', label: 'BETTER', vector: [0.8, 0.2] },
    { name: 'd', label: 'WORSE', vector: [0.1, 0.9] },
    { name: 'e', label: 'WORSE', vector: [0, 1] },
  ];
  const picked = balancedRetrieve(query, candidates, { topK: 4, minMinority: 2 });
  assert.equal(picked.length, 4);
  const worseCount = picked.filter((p) => p.label === 'WORSE').length;
  assert.ok(worseCount >= 2);
  assert.equal(picked[0].ref.name, 'a');
});

test('balancedRetrieve keeps the minority quota when both classes are equally sized', () => {
  const query = [1, 0];
  const candidates = [
    { name: 'bet-a', label: 'BETTER', vector: [1, 0] },
    { name: 'bet-b', label: 'BETTER', vector: [0.9, 0.1] },
    { name: 'wor-a', label: 'WORSE', vector: [0, 1] },
    { name: 'wor-b', label: 'WORSE', vector: [0, 0] },
  ];
  const picked = balancedRetrieve(query, candidates, { topK: 3, minMinority: 2 });
  assert.equal(picked.length, 3);
  assert.equal(picked.filter((p) => p.label === 'WORSE').length, 2);
  assert.equal(new Set(picked.map((p) => p.ref.name)).size, 3);
  assert.ok(picked.some((p) => p.ref.name === 'bet-a'));
  for (let i = 1; i < picked.length; i += 1) {
    assert.ok(picked[i - 1].similarity >= picked[i].similarity);
  }
});

test('balancedRetrieve holds topK without duplicates when the minority class is scarce', () => {
  const query = [1, 0];
  const candidates = [
    { name: 'bet-a', label: 'BETTER', vector: [1, 0] },
    { name: 'bet-b', label: 'BETTER', vector: [0.9, 0.1] },
    { name: 'bet-c', label: 'BETTER', vector: [0.8, 0.2] },
    { name: 'wor-a', label: 'WORSE', vector: [0.1, 0.9] },
  ];
  const picked = balancedRetrieve(query, candidates, { topK: 3, minMinority: 2 });
  assert.equal(picked.length, 3);
  assert.equal(picked.filter((p) => p.label === 'WORSE').length, 1);
  assert.equal(new Set(picked.map((p) => p.ref.name)).size, 3);
});

test('balancedRetrieve rejects bad labels and options', () => {
  assert.throws(() => balancedRetrieve([1], [{ label: 'MAYBE', vector: [1] }]), TypeError);
  assert.throws(() => balancedRetrieve([1], [{ label: 'BETTER', vector: [1] }], { topK: 0 }), TypeError);
  assert.throws(() => balancedRetrieve([1], []), TypeError);
});

test('buildFewShotPrompt includes required sections', () => {
  const prompt = buildFewShotPrompt({
    baselineGroupCodes: [3, 7, 1],
    perturbationExemplars: [{ name: 'drugX', effect: 'up' }],
    drugTargets: ['T1'],
    drugPathways: ['P1'],
    contextCue: 'in vitro PBMC',
    moduleGenes: ['CD3D'],
    moduleDirection: 'aged-up',
    referenceCompounds: [{ name: 'ref1', label: 'WORSE' }],
  });
  assert.match(prompt, /<rvq3><rvq7><rvq1>/);
  assert.match(prompt, /\[context\] in vitro PBMC/);
  assert.match(prompt, /\[module\] direction=aged-up genes=CD3D/);
  assert.match(prompt, /\[reference\] ref1 label=WORSE/);
});

test('buildFewShotPrompt rejects invalid direction and labels', () => {
  assert.throws(() => buildFewShotPrompt({ baselineGroupCodes: [1], moduleDirection: 'up' }), TypeError);
  assert.throws(
    () => buildFewShotPrompt({ baselineGroupCodes: [1], moduleDirection: 'aged-up', referenceCompounds: [{ name: 'x', label: 'BAD' }] }),
    TypeError,
  );
});

test('parseDecision extracts fields and validates range', () => {
  const out = parseDecision('DECISION: BETTER\nCONFIDENCE: 8\nRATIONALE: because');
  assert.deepEqual(out, { decision: 'BETTER', confidence: 8, rationale: 'because' });
  assert.throws(() => parseDecision('CONFIDENCE: 8'), Error);
  assert.throws(() => parseDecision('DECISION: BETTER\nCONFIDENCE: 11'), RangeError);
  assert.throws(() => parseDecision('DECISION: BETTER\nCONFIDENCE: 11\nRATIONALE: out of range'), RangeError);
  assert.throws(() => parseDecision('DECISION: BETTER\nCONFIDENCE: 5'), Error);
  assert.throws(() => parseDecision(''), TypeError);
});

test('buildDeterministicCodebooks is reproducible and shaped', () => {
  const a = buildDeterministicCodebooks('seed', 2, 3, 4);
  const b = buildDeterministicCodebooks('seed', 2, 3, 4);
  assert.deepEqual(a, b);
  assert.equal(a.length, 2);
  assert.equal(a[0].length, 3);
  assert.equal(a[0][0].length, 4);
  assert.throws(() => buildDeterministicCodebooks('', 1, 1, 1), TypeError);
});

test('summarizeMemoryState renders fields', () => {
  const s = summarizeMemoryState({ codebookLevels: 8, codebookSize: 32, exemplarPoolSize: 5, lastPromptLines: 3, lastDecision: { decision: 'WORSE', confidence: 4 } });
  assert.match(s, /codebooks=8x32/);
  assert.match(s, /lastDecision=WORSE@4/);
});

test('apply registers prefixed section and context', () => {
  const sections = [];
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
    provide: (k, v) => { provided[k] = v; },
  };
  const svc = apply(fakeCtx, {});
  assert.equal(sections.length, 1);
  assert.equal(contexts.length, 1);
  assert.ok(sections[0].name.startsWith('vcRvqCtx'));
  assert.ok(contexts[0].name.startsWith('vcRvqCtx'));
  assert.ok(provided.vcRvqCtxMemory);
  const text = sections[0].text();
  assert.match(text, /codebooks=8x32/);
  assert.match(text, /residual-quantization/);
  svc.recordDecision('DECISION: BETTER\nCONFIDENCE: 6\nRATIONALE: ok');
  assert.match(sections[0].text(), /lastDecision=BETTER@6/);
});

export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx && ctx.systemPrompt, 'ctx.systemPrompt required');
  const service = (ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('vcRvqCtxMemory') : undefined)
    ?? ctx.vcRvqCtxMemory;
  assert.ok(service, 'vcRvqCtxMemory service must be provided');

  const books = buildDeterministicCodebooks('runtime', 8, 32, 6);
  const encoded = service.encode([0.1, -0.2, 0.3, 0.4, -0.5, 0.6], books);
  assert.equal(encoded.codes.length, 8);
  for (const c of encoded.codes) {
    assert.ok(Number.isInteger(c) && c >= 0 && c < 32);
  }

  const grouped = service.groupCodes([encoded.codes, encoded.codes, [0, 0, 0, 0, 0, 0, 0, 0]]);
  assert.equal(grouped.codes.length, 8);
  assert.ok(grouped.support[0] > 0.5);

  const picked = service.retrieve(
    [1, 0, 0, 0, 0, 0],
    [
      { name: 'a', label: 'BETTER', vector: [1, 0, 0, 0, 0, 0] },
      { name: 'b', label: 'BETTER', vector: [0.9, 0.1, 0, 0, 0, 0] },
      { name: 'c', label: 'WORSE', vector: [0, 1, 0, 0, 0, 0] },
      { name: 'd', label: 'WORSE', vector: [0, 0, 1, 0, 0, 0] },
    ],
    { topK: 3, minMinority: 2 },
  );
  assert.equal(picked.length, 3);
  assert.ok(picked.filter((p) => p.label === 'WORSE').length >= 2);
  assert.equal(new Set(picked.map((p) => p.ref.name)).size, 3);

  const prompt = service.buildPrompt({
    baselineGroupCodes: grouped.codes,
    perturbationExemplars: [{ name: 'ex1', effect: 'down' }],
    drugTargets: ['TNF'],
    drugPathways: ['NF-kB'],
    contextCue: 'in vitro PBMC culture',
    moduleGenes: ['CD3D', 'IL32'],
    moduleDirection: 'aged-down',
    referenceCompounds: picked.map((p) => ({ name: p.ref.name, label: p.label })),
  });
  assert.match(prompt, /\[baseline-cell\] RVQ=/);
  assert.match(prompt, /direction=aged-down/);

  const parsed = service.recordDecision('DECISION: WORSE\nCONFIDENCE: 5\nRATIONALE: weak shift');
  assert.equal(parsed.decision, 'WORSE');

  const assembled = await ctx.systemPrompt.assemble({});
  const allText = [
    ...(assembled.sections || []).map((s) => String(s.text)),
    ...(assembled.contexts || []).map((c) => String(c.text)),
  ].join('\n');
  assert.match(allText, /vc-rvq-context-memory/);
  assert.match(allText, /lastDecision=WORSE@5/);

  assert.throws(() => service.encode([1, 2], []), TypeError);
  assert.throws(() => service.recordDecision('no fields'), Error);
}