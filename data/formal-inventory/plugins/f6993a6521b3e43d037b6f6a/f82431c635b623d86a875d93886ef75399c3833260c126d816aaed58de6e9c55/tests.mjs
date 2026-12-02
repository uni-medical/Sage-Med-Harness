// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  makePairKey,
  makeTripletKey,
  aggregateEvidence,
  weakestLevel,
  detectNewEvidence,
  nextPendingStage,
  renderEvidenceBlock,
} from './index.mjs';

test('name and inject are declared', () => {
  assert.equal(name, 'pgxai-evidence-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('makePairKey normalizes case and whitespace', () => {
  assert.equal(makePairKey(' CYP2B6 ', 'Efavirenz'), 'cyp2b6|efavirenz');
  assert.equal(makeTripletKey('CYP2B6', 'Efavirenz', 'Poor Metabolizer'), 'cyp2b6|efavirenz|poor metabolizer');
});

test('makePairKey rejects empty input', () => {
  assert.throws(() => makePairKey('', 'x'), TypeError);
  assert.throws(() => makePairKey('x', '   '), TypeError);
});

test('aggregateEvidence clusters by allele and separates supporting/conflicting', () => {
  const records = aggregateEvidence([
    { allele: '*6', pmid: 111, effect: 'reduced activity', evidenceType: 'Clinical', level: 'High' },
    { allele: '*6', pmid: 222, effect: 'reduced activity', evidenceType: 'In vitro', level: 'Moderate' },
    { allele: '*6', pmid: 333, effect: 'no effect', evidenceType: 'Clinical', level: 'Weak', conflicting: true },
    { allele: '*1', pmid: 444, effect: 'normal activity', evidenceType: 'Clinical', level: 'High' },
  ]);
  assert.equal(records.length, 2);
  const star6 = records.find((r) => r.allele === '*6');
  assert.deepEqual(star6.supportingPmids, ['111', '222']);
  assert.deepEqual(star6.conflictingPmids, ['333']);
  assert.equal(star6.level, 'Weak');
  assert.equal(star6.mainEffect, 'reduced activity; no effect');
  const star1 = records.find((r) => r.allele === '*1');
  assert.equal(star1.level, 'High');
});

test('aggregateEvidence rejects invalid level and non-array input', () => {
  assert.throws(() => aggregateEvidence([{ allele: '*2', pmid: 1, level: 'VeryHigh' }]), TypeError);
  assert.throws(() => aggregateEvidence('nope'), TypeError);
});

test('weakestLevel is conservative', () => {
  assert.equal(weakestLevel(['High', 'High']), 'High');
  assert.equal(weakestLevel(['High', 'Moderate']), 'Moderate');
  assert.equal(weakestLevel(['Moderate', 'Weak']), 'Weak');
  assert.equal(weakestLevel([]), 'Weak');
});

test('detectNewEvidence finds unseen PMIDs only', () => {
  const r = detectNewEvidence([111, '222'], [222, 333, '444']);
  assert.equal(r.hasNew, true);
  assert.deepEqual(r.newPmids, ['333', '444']);
  const none = detectNewEvidence([111], [111]);
  assert.equal(none.hasNew, false);
  assert.deepEqual(none.newPmids, []);
});

test('detectNewEvidence rejects malformed PMIDs', () => {
  assert.throws(() => detectNewEvidence([], ['abc']), TypeError);
  assert.throws(() => detectNewEvidence([], [0]), TypeError);
});

test('nextPendingStage returns first non-completed stage', () => {
  assert.equal(nextPendingStage({}), 'retrieval');
  assert.equal(
    nextPendingStage({ retrieval: 'completed', extraction: 'completed', annotation: 'failed' }),
    'annotation'
  );
  assert.equal(
    nextPendingStage({ retrieval: 'completed', extraction: 'completed', annotation: 'completed', structuring: 'completed', recommendation: 'completed' }),
    null
  );
});

test('renderEvidenceBlock includes allele, level and PMIDs', () => {
  const text = renderEvidenceBlock({
    gene: 'CYP2B6',
    drug: 'efavirenz',
    phenotype: 'poor metabolizer',
    level: 'Moderate',
    aggregated: [
      { allele: '*6', mainEffect: 'reduced activity', supportingPmids: ['111'], conflictingPmids: [], evidenceTypes: ['Clinical'], level: 'Moderate' },
    ],
    recommendation: 'reduce dose',
  });
  assert.match(text, /CYP2B6/);
  assert.match(text, /\*6/);
  assert.match(text, /111/);
  assert.match(text, /reduce dose/);
});

function makeFakeCtx() {
  const contexts = [];
  const provided = new Map();
  return {
    contexts,
    provided,
    systemPrompt: {
      context(spec) { contexts.push(spec); },
      section(spec) { contexts.push(spec); },
      assemble() {
        return {
          sections: [],
          contexts: contexts.map((c) => ({ name: c.name, order: c.order, text: typeof c.text === 'function' ? c.text() : c.text })),
          variables: {},
          tools: [],
        };
      },
    },
    provide(key, value) { provided.set(key, value); },
  };
}

test('apply registers prefixed service and dynamic context', () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});
  assert.ok(ctx.provided.has('pgxaiEvidenceMemoryStore'));
  assert.equal(ctx.contexts.length, 1);
  assert.equal(ctx.contexts[0].name, 'pgxaiEvidenceMemoryEvidenceBlock');
  const before = ctx.systemPrompt.assemble();
  assert.equal(before.contexts[0].text, '');
  svc.upsertEntry({
    gene: 'DPYD',
    drug: 'fluorouracil',
    phenotype: 'poor metabolizer',
    annotations: [{ allele: '*2A', pmid: 555, effect: 'no function', evidenceType: 'Clinical', level: 'High' }],
    recommendation: 'avoid fluorouracil',
  });
  const after = ctx.systemPrompt.assemble();
  assert.match(after.contexts[0].text, /DPYD/);
  assert.match(after.contexts[0].text, /avoid fluorouracil/);
  assert.match(after.contexts[0].text, /555/);
});

test('apply rejects ctx without systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
});

test('ingestLiterature marks affected entries stale only when new PMIDs appear', () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});
  svc.upsertEntry({
    gene: 'SLCO1B1',
    drug: 'atorvastatin',
    phenotype: 'poor function',
    annotations: [{ allele: '*5', pmid: 777, effect: 'reduced transport', evidenceType: 'Clinical', level: 'Moderate' }],
  });
  const noNew = svc.ingestLiterature({ gene: 'SLCO1B1', drug: 'atorvastatin', pmids: [777] });
  assert.equal(noNew.hasNew, false);
  assert.deepEqual(noNew.affected, []);
  const withNew = svc.ingestLiterature({ gene: 'SLCO1B1', drug: 'atorvastatin', pmids: [777, 888] });
  assert.equal(withNew.hasNew, true);
  assert.deepEqual(withNew.newPmids, ['888']);
  assert.equal(withNew.affected.length, 1);
  const entry = svc.getEntry('SLCO1B1', 'atorvastatin', 'poor function');
  assert.equal(entry.stale, true);
  assert.equal(svc.nextStage('SLCO1B1', 'atorvastatin', 'poor function'), 'retrieval');
  assert.equal(svc.listAudit().length, 2);
});

test('markStage advances nextStage and rejects unknown stage', () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});
  svc.upsertEntry({ gene: 'G', drug: 'D', phenotype: 'P', annotations: [] });
  svc.markStage('G', 'D', 'P', 'retrieval', 'completed');
  assert.equal(svc.nextStage('G', 'D', 'P'), 'extraction');
  assert.throws(() => svc.markStage('G', 'D', 'P', 'bogus', 'completed'), TypeError);
});

test('reads return snapshots so later writes do not rewrite earlier revisions', () => {
  const svc = apply(makeFakeCtx(), {});
  const first = svc.upsertEntry({
    gene: 'G', drug: 'D', phenotype: 'P',
    annotations: [{ allele: '*1', pmid: 1, level: 'High' }],
  });
  assert.equal(first.revision, 1);
  const read = svc.getEntry('G', 'D', 'P');
  assert.equal(read.revision, 1);
  const second = svc.upsertEntry({
    gene: 'G', drug: 'D', phenotype: 'P',
    annotations: [{ allele: '*1', pmid: 2, level: 'Moderate' }],
  });
  assert.equal(second.revision, 2);
  assert.equal(read.revision, 1, 'an earlier snapshot must not observe later revisions');
  assert.deepEqual(read.annotations.map((a) => String(a.pmid)), ['1']);
  assert.equal(read.level, 'High');
  assert.deepEqual(second.annotations.map((a) => String(a.pmid)), ['2']);
  svc.markStage('G', 'D', 'P', 'retrieval', 'completed');
  assert.equal(read.stageStatus.retrieval, 'pending', 'snapshot stage status must not change retroactively');
  assert.equal(svc.getEntry('G', 'D', 'P').stageStatus.retrieval, 'completed');
  const pair = svc.entriesForPair('G', 'D');
  assert.equal(pair.length, 1);
  svc.clearStale('G', 'D', 'P');
  assert.equal(pair[0].revision, 2, 'pair index snapshots must not alias live entries');
});

// 真实 DSH Profile 运行时检查：宿主已按 cordis.patch.yml 加载本插件，检查必须观察
// 已注册的服务与真实 systemPrompt；不能在这里再次 apply（同一上下文重复注册同名
// 服务会直接抛错，且新 store 的写入不会出现在已注册的 context 中）。
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real DSH host ctx');
  assert.equal(typeof ctx.reflect?.get, 'function', 'host must expose ctx.reflect.get');
  const service = ctx.reflect.get('pgxaiEvidenceMemoryStore');
  assert.ok(service, 'the loaded profile must register pgxaiEvidenceMemoryStore');
  for (const method of [
    'addDocument', 'getDocument', 'listDocuments', 'upsertEntry', 'getEntry', 'entriesForPair',
    'markStage', 'markStale', 'clearStale', 'listAudit', 'ingestLiterature', 'nextStage', 'renderBlock',
  ]) {
    assert.equal(typeof service[method], 'function', 'live service must expose ' + method);
  }
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'host must expose systemPrompt.assemble');

  // 每次自检使用互不冲突的探针标识，避免同一宿主的后续调用互相污染。
  const stamp = String(Date.now() % 1000000);
  const gene = 'PGXAI_TEST_GENE_' + stamp;
  const drug = 'pgxai-test-drug';
  const phenotype = 'poor metabolizer';
  const pmidA = '9' + stamp.padStart(6, '0');
  const pmidB = '8' + stamp.padStart(6, '0');

  const findContext = (assembly) => (Array.isArray(assembly?.contexts) ? assembly.contexts : [])
    .find((entry) => entry.name === 'pgxaiEvidenceMemoryEvidenceBlock');

  assert.equal(service.getEntry(gene, drug, phenotype), null, 'probe triplet must start empty');

  const before = await ctx.systemPrompt.assemble({});
  const beforeContext = findContext(before);
  assert.ok(beforeContext, 'plugin must register pgxaiEvidenceMemoryEvidenceBlock on the live prompt');
  assert.equal(String(beforeContext.text).includes(gene), false, 'empty store must not inject the probe gene');

  // 以 PMID 为键的文档存储：新建、数值/字符串等价、重复登记只更新正文。
  const created = service.addDocument({ pmid: pmidA, gene, drug, text: 'probe abstract' });
  assert.equal(created.created, true, 'first addDocument must create the record');
  assert.equal(service.getDocument(Number(pmidA))?.pmid, pmidA, 'numeric and string PMIDs must be one record');
  assert.equal(service.addDocument({ pmid: pmidA, gene, drug, text: 'revised abstract' }).created, false, 'repeat addDocument must not duplicate');
  assert.equal(service.getDocument(pmidA).text, 'revised abstract', 'repeat addDocument must update the text');
  assert.equal(service.listDocuments().filter((doc) => doc.pmid === pmidA).length, 1, 'documents deduplicate by PMID');

  // 按等位基因聚合：支持/冲突分开、保守等级合并。
  const entry = service.upsertEntry({
    gene,
    drug,
    phenotype,
    annotations: [
      { allele: '*9', pmid: pmidA, effect: 'reduced enzyme activity', evidenceType: 'Clinical', level: 'High' },
      { allele: '*9', pmid: pmidB, effect: 'reduced enzyme activity', evidenceType: 'In vitro', level: 'Weak', conflicting: true },
    ],
    recommendation: 'consider reduced dose under monitoring',
  });
  assert.equal(entry.level, 'Weak', 'weakest per-allele level must decide the triplet level');
  const star9 = entry.aggregated.find((record) => record.allele === '*9');
  assert.deepEqual(star9.supportingPmids, [pmidA], 'supporting PMIDs stay separate from conflicts');
  assert.deepEqual(star9.conflictingPmids, [pmidB], 'conflicting PMIDs stay separate from support');
  assert.equal(star9.level, 'Weak', 'High plus conflicting Weak evidence must merge conservatively');

  // 动态注入：写入真实服务后，同一宿主的下一次 assemble 必须反映该状态。
  const after = await ctx.systemPrompt.assemble({});
  const afterContext = findContext(after);
  assert.ok(afterContext, 'assemble must keep the evidence memory context');
  const afterText = String(afterContext.text);
  assert.ok(afterText.includes(gene), 'assembled prompt must include the current probe gene');
  assert.ok(afterText.includes(pmidA), 'assembled prompt must include the supporting PMID');
  assert.ok(afterText.includes('consider reduced dose under monitoring'), 'assembled prompt must include the recommendation');
  assert.ok(service.renderBlock(gene, drug, phenotype).includes('reduce'), 'renderBlock must expose the same block');
  assert.equal(service.renderBlock(gene, drug, 'ultrarapid metabolizer'), null, 'unknown triplet must not render a block');

  // 增量刷新：只有新 PMID 才使受影响三元组 stale 并重置阶段。
  for (const stage of ['retrieval', 'extraction', 'annotation', 'structuring', 'recommendation']) {
    service.markStage(gene, drug, phenotype, stage, 'completed');
  }
  assert.equal(service.nextStage(gene, drug, phenotype), null, 'completed stages must leave no next stage');
  const auditBefore = service.listAudit().length;
  const known = service.ingestLiterature({ gene, drug, pmids: [pmidA, pmidB] });
  assert.equal(known.hasNew, false, 'known PMIDs must not be reported as new');
  assert.deepEqual(known.affected, [], 'known PMIDs must not invalidate any triplet');
  assert.equal(service.getEntry(gene, drug, phenotype).stale, false, 'known PMIDs must not mark the triplet stale');
  assert.equal(service.listAudit().length, auditBefore + 1, 'every scan must be audited');

  const freshPmid = '7' + stamp.padStart(6, '0');
  const scan = service.ingestLiterature({ gene, drug, pmids: [pmidA, freshPmid] });
  assert.equal(scan.hasNew, true, 'unseen PMIDs must be reported as new');
  assert.deepEqual(scan.newPmids, [freshPmid], 'only unseen PMIDs are reported');
  assert.equal(scan.affected.length, 1, 'the affected gene-drug triplet must be invalidated');
  const staleEntry = service.getEntry(gene, drug, phenotype);
  assert.equal(staleEntry.stale, true, 'new evidence must mark the triplet stale');
  assert.equal(service.nextStage(gene, drug, phenotype), 'retrieval', 'stale triplet restarts at retrieval');
  assert.equal(service.listAudit().at(-1).type, 'literature-scan', 'scan audit record must carry its type');
  assert.deepEqual(service.listAudit().at(-1).newPmids, [freshPmid], 'scan audit must record the new PMIDs');
  service.clearStale(gene, drug, phenotype);
  assert.equal(service.getEntry(gene, drug, phenotype).stale, false, 'stale must be clearable after the rerun');

  assert.throws(() => service.upsertEntry({ gene, drug, phenotype, annotations: [{ allele: '*9', pmid: 'not-a-pmid' }] }), TypeError);
  assert.throws(() => service.markStage(gene, drug, phenotype, 'unknown-stage', 'completed'), TypeError);
  assert.throws(() => service.markStage(gene, drug, phenotype, 'retrieval', 'unknown-status'), TypeError);
  assert.equal(service.nextStage('PGXAI_UNKNOWN_' + stamp, 'no-such-drug', phenotype), 'retrieval', 'unknown triplet starts at retrieval');
}
