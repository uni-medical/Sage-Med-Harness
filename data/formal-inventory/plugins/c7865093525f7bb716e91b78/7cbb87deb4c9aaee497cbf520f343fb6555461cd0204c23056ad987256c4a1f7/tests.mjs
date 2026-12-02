// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  createPipeline,
  STAGE_IDS,
  scorePath,
  comparePaths,
  verifyEvidenceSpan,
  verifyOntologyName,
  shouldProcess,
  shouldDeleteEdge,
  mergeSources,
  rankCandidates,
  planStages,
  priorFor,
} from './index.mjs';

test('plugin exports a plain cordis plugin face (no @dsh/core)', () => {
  assert.equal(name, 'deeproot-pipeline');
  assert.ok(Array.isArray(inject), 'inject must be a service list');
  assert.ok(inject.includes('systemPrompt'), 'the protocol section needs systemPrompt');
  assert.ok(inject.includes('tools'), 'the execution consumer needs tools');
  assert.ok(inject.includes('agents'), 'the stage executor needs the agent registry');
  assert.equal(typeof apply, 'function');
});

test('scorePath: weakest-link bucket and multiplicative score', () => {
  const r = scorePath(['chembl mechanism', 'ot association strong']);
  assert.equal(r.bucket, 'T1');
  assert.ok(Math.abs(r.score - 0.95 * 0.85) < 1e-9);
});

test('scorePath: weak edge dominates bucket', () => {
  const r = scorePath(['chembl mechanism', 'chembl activity weak']);
  assert.equal(r.bucket, 'T4');
  const expected = priorFor('chembl mechanism').c * priorFor('chembl activity weak').c;
  assert.ok(Math.abs(r.score - expected) < 1e-12, 'score must be recomputed from the declared priors');
});

test('scorePath: rejects empty and unknown', () => {
  assert.throws(() => scorePath([]), /non-empty/);
  assert.throws(() => scorePath(['nope']), /unknown evidence type/);
});

test('comparePaths: bucket first then score desc', () => {
  const a = { bucket: 'T1', score: 0.5 };
  const b = { bucket: 'T2', score: 0.9 };
  assert.ok(comparePaths(a, b) < 0);
  const c = { bucket: 'T1', score: 0.8 };
  assert.ok(comparePaths(a, c) > 0);
  assert.equal(comparePaths(a, { bucket: 'T1', score: 0.5 }), 0);
});

test('verifyEvidenceSpan: whitespace-normalized substring', () => {
  assert.deepEqual(verifyEvidenceSpan('opens  depression', 'Fritillaria opens depression and resolves binding'), { ok: true });
  assert.equal(verifyEvidenceSpan('opens sadness', 'Fritillaria opens depression').ok, false);
  assert.equal(verifyEvidenceSpan('   ', 'anything').ok, false);
  assert.throws(() => verifyEvidenceSpan(1, 'x'), /two strings/);
});

test('verifyOntologyName: tolerant exact match only', () => {
  const cands = [{ name: 'Erectile Dysfunction', code: 'N52' }];
  assert.deepEqual(verifyOntologyName('erectile-dysfunction', cands), { ok: true, code: 'N52', name: 'Erectile Dysfunction' });
  assert.equal(verifyOntologyName('Erectile Disorder', cands).ok, false);
  assert.equal(verifyOntologyName('', cands).ok, false);
  assert.throws(() => verifyOntologyName('x', 'notarray'), /candidate array/);
});

test('shouldProcess: status IS NULL default, retry and force modes', () => {
  assert.equal(shouldProcess({ status: null }), true);
  assert.equal(shouldProcess({}), true);
  assert.equal(shouldProcess({ status: 'ok' }), false);
  assert.equal(shouldProcess({ status: 'error' }), false);
  assert.equal(shouldProcess({ status: 'error' }, { retryMisses: true }), true);
  assert.equal(shouldProcess({ status: 'ok' }, { forceRelink: true }), true);
  assert.throws(() => shouldProcess(null), /requires a node/);
});

test('shouldDeleteEdge: only terminal statuses under forceRelink', () => {
  assert.equal(shouldDeleteEdge({ status: 'ok' }), false);
  assert.equal(shouldDeleteEdge({ status: 'ok' }, { forceRelink: true }), true);
  assert.equal(shouldDeleteEdge({ status: 'in_flight' }, { forceRelink: true }), false);
  assert.throws(() => shouldDeleteEdge(undefined), /requires an edge/);
});

test('mergeSources: collapse on canonical name+part, keep highest degree', () => {
  const { keepers, archived } = mergeSources([
    { name: 'A', canonicalName: 'Ginseng', canonicalPart: 'root', degree: 2 },
    { name: 'B', canonicalName: 'ginseng', canonicalPart: 'Root', degree: 5 },
    { name: 'C', canonicalName: 'Licorice', canonicalPart: 'root', degree: 1 },
  ]);
  assert.equal(keepers.length, 2);
  assert.equal(keepers[0].name, 'B');
  assert.deepEqual(archived, [{ name: 'A', reason: 'merged into:B' }]);
  assert.throws(() => mergeSources([{ name: 'X' }]), /canonicalName/);
});

test('rankCandidates: loop closure, bucket, sources, maladies, score', () => {
  const ranked = rankCandidates([
    { id: 'no-loop', hasLoopClosure: false, forwardMaxScore: 0.99 },
    { id: 't2', hasLoopClosure: true, forwardBucket: 'T2', uniqueSources: 1, uniqueMaladies: 1, forwardMaxScore: 0.5 },
    { id: 't1-low', hasLoopClosure: true, forwardBucket: 'T1', uniqueSources: 1, uniqueMaladies: 1, forwardMaxScore: 0.3 },
    { id: 't1-high', hasLoopClosure: true, forwardBucket: 'T1', uniqueSources: 1, uniqueMaladies: 1, forwardMaxScore: 0.6 },
  ]);
  assert.deepEqual(ranked.map((r) => r.id), ['t1-high', 't1-low', 't2', 'no-loop']);
  assert.throws(() => rankCandidates('x'), /requires an array/);
});

test('planStages: dependency order and cycle detection', () => {
  const order = planStages();
  assert.equal(order[0], 'extraction');
  assert.ok(order.indexOf('auditor') < order.indexOf('malady-disease'));
  assert.ok(order.indexOf('compound-target') < order.indexOf('target-disease'));
  assert.equal(order[order.length - 1], 'reviewer');
  assert.throws(() => planStages([{ id: 'a', deps: ['b'] }, { id: 'b', deps: ['a'] }]), /cyclic/);
  assert.throws(() => planStages([{ id: 'a', deps: ['missing'] }]), /unknown dependency/);
});

// ---------- 执行消费者：真实阶段驱动（脚本化 stage executor） ----------
const CORPUS = 'Fritillaria opens depression and resolves binding. Ginseng tonifies qi.';

function stageScript(overrides = {}) {
  const base = {
    extraction: JSON.stringify({
      sources: [
        { name: 'Fritillaria', part: 'bulb', degree: 1 },
        { name: 'Ginseng', part: 'root', degree: 1 },
      ],
      maladies: [{ name: 'depression' }],
      preparations: [{ name: 'Fritillaria powder', source: 'Fritillaria' }],
      edges: [
        {
          id: 'e1',
          type: 'TREATS TRADITIONALLY',
          source: 'Fritillaria',
          malady: 'depression',
          evidenceSpan: 'opens depression',
        },
      ],
    }),
    auditor: JSON.stringify({ canonical: [{ name: 'Fritillaria', canonicalName: 'Fritillaria', canonicalPart: 'bulb' }] }),
    'malady-disease': JSON.stringify({ mappings: [{ malady: 'depression', proposedName: 'depression' }] }),
    'source-compound': JSON.stringify({ compounds: [{ name: 'peimine', source: 'Fritillaria' }] }),
    'compound-target': JSON.stringify({
      targets: [{ compound: 'peimine', target: 'hERG', evidenceType: 'chembl activity weak' }],
    }),
    'target-disease': JSON.stringify({
      associations: [{ target: 'hERG', disease: 'depression', evidenceType: 'ot association strong' }],
    }),
    reviewer: JSON.stringify({ approved: ['depression'] }),
  };
  return { ...base, ...overrides };
}

function scriptedPipeline(script = stageScript()) {
  const calls = [];
  const pipeline = createPipeline({
    spawnStage: async ({ stage, prompt }) => {
      calls.push({ stage, prompt });
      const reply = script[stage];
      if (typeof reply === 'function') return reply({ stage, prompt });
      if (typeof reply !== 'string') throw new Error(`no scripted reply for stage ${stage}`);
      return reply;
    },
  });
  return { pipeline, calls };
}

const CANDIDATES = [{ name: 'Depression', code: 'F32' }];

test('pipeline: spawns stages in the planStages order and finishes with reviewer', async () => {
  const { pipeline, calls } = scriptedPipeline();
  const result = await pipeline.run({ corpus: CORPUS, candidates: CANDIDATES });
  assert.equal(result.stopped, 'completed');
  assert.deepEqual(calls.map((c) => c.stage), planStages(), 'the stage plan must drive execution order');
  assert.deepEqual(
    result.stages.map((s) => s.status),
    STAGE_IDS.map(() => 'ok'),
    'every stage must be stamped ok only after its deterministic jobs passed',
  );
  const reviewer = result.stages.find((s) => s.id === 'reviewer');
  assert.equal(reviewer.summary.ranked, 1, 'Discovery ranking must be computed deterministically at the reviewer');
});

test('pipeline: stage prompts carry the verbatim corpus and never leak ontology codes', async () => {
  const { pipeline, calls } = scriptedPipeline();
  await pipeline.run({ corpus: CORPUS, candidates: CANDIDATES });
  const extraction = calls.find((c) => c.stage === 'extraction');
  assert.ok(extraction.prompt.includes(CORPUS), 'the extraction stage must receive the real chunk');
  const malady = calls.find((c) => c.stage === 'malady-disease');
  assert.ok(malady.prompt.includes('Depression'), 'the malady stage must see the candidate names');
  assert.ok(!malady.prompt.includes('F32'), 'codes must never be shown to the model, only recovered downstream');
});

test('pipeline: codes come from the verified candidate, not from the model', async () => {
  const { pipeline } = scriptedPipeline();
  const result = await pipeline.run({ corpus: CORPUS, candidates: CANDIDATES });
  assert.equal(result.detail.mappings.length, 1);
  assert.equal(result.detail.mappings[0].status, 'ok');
  assert.equal(result.detail.mappings[0].code, 'F32');
});

test('pipeline: a fuzzy proposal is recorded as no_match and stops the run', async () => {
  const { pipeline, calls } = scriptedPipeline(
    stageScript({ 'malady-disease': JSON.stringify({ mappings: [{ malady: 'depression', proposedName: 'Depressive Disorder' }] }) }),
  );
  const result = await pipeline.run({ corpus: CORPUS, candidates: CANDIDATES, maxRetries: 1 });
  assert.equal(result.stopped, 'malady-disease:no_match');
  assert.equal(result.detail.mappings[0].status, 'no_match');
  assert.equal(result.detail.unverified.length, 1);
  assert.equal(calls.filter((c) => c.stage === 'malady-disease').length, 2, 'retry-misses must re-run the stage once');
  assert.equal(result.stages.find((s) => s.id === 'source-compound').status, null, 'a failed stage must block its branch');
});

test('pipeline: hallucinated evidence is soft-archived and the auditor reports no_match', async () => {
  const { pipeline } = scriptedPipeline(
    stageScript({
      extraction: JSON.stringify({
        sources: [{ name: 'Fritillaria', part: 'bulb', degree: 1 }],
        maladies: [{ name: 'depression' }],
        edges: [
          {
            id: 'e1',
            type: 'TREATS TRADITIONALLY',
            source: 'Fritillaria',
            malady: 'depression',
            evidenceSpan: 'Fritillaria cures everything', // absent from the corpus
          },
        ],
      }),
    }),
  );
  const result = await pipeline.run({ corpus: CORPUS, candidates: CANDIDATES });
  assert.equal(result.stopped, 'auditor:no_match');
  const archivedEdge = result.detail.archived.find((a) => a.kind === 'edge');
  assert.ok(archivedEdge, 'the failed edge must be soft-archived, never deleted silently');
  assert.equal(archivedEdge.reason, 'hallucinated evidence');
  assert.equal(result.stages.find((s) => s.id === 'auditor').status, 'no_match');
});

test('pipeline: unknown evidence type aborts compound-target and retries the declared number of times', async () => {
  const { pipeline, calls } = scriptedPipeline(
    stageScript({
      'compound-target': JSON.stringify({
        targets: [{ compound: 'peimine', target: 'hERG', evidenceType: 'made up evidence' }],
      }),
    }),
  );
  const result = await pipeline.run({ corpus: CORPUS, candidates: CANDIDATES, maxRetries: 2 });
  assert.equal(result.stopped, 'compound-target:error');
  assert.match(String(result.detail.stages.find((s) => s.id === 'compound-target').lastError), /unknown evidence type/);
  assert.equal(calls.filter((c) => c.stage === 'compound-target').length, 3, 'one initial attempt plus maxRetries');
});

test('pipeline: re-run is idempotent (terminal stages are cached, not re-executed)', async () => {
  const { pipeline, calls } = scriptedPipeline();
  await pipeline.run({ corpus: CORPUS, candidates: CANDIDATES });
  const before = calls.length;
  const again = await pipeline.run({ corpus: CORPUS, candidates: CANDIDATES });
  assert.equal(calls.length, before, 'a completed pipeline must not spawn another stage turn');
  assert.deepEqual(
    again.ran.map((r) => r.status),
    STAGE_IDS.map(() => 'cached'),
  );
});

test('pipeline: force-relink resets a terminal stage so its branch re-executes', async () => {
  const { pipeline, calls } = scriptedPipeline();
  await pipeline.run({ corpus: CORPUS, candidates: CANDIDATES });
  const before = calls.length;
  const relink = pipeline.relink({ stages: ['reviewer'] });
  assert.deepEqual(relink.relinked, ['reviewer']);
  assert.deepEqual(relink.deleted, ['reviewer'], 'a terminal stage is deleted before it is re-linked');
  const again = await pipeline.run({ corpus: CORPUS, candidates: CANDIDATES });
  assert.equal(calls.length, before + 1, 'only the relinked stage may be re-executed');
  assert.equal(calls[calls.length - 1].stage, 'reviewer');
  assert.equal(again.stopped, 'completed');
});

test('pipeline: the error status is retryable but never selected by a default re-run', async () => {
  const { pipeline } = scriptedPipeline(stageScript({ 'source-compound': 'not json at all' }));
  const result = await pipeline.run({ corpus: CORPUS, candidates: CANDIDATES, maxRetries: 0 });
  assert.equal(result.stopped, 'source-compound:error');
  const node = result.stages.find((s) => s.id === 'source-compound');
  assert.equal(node.status, 'error');
  assert.equal(shouldProcess(node), false);
  assert.equal(shouldProcess(node, { retryMisses: true }), true);
});

test('pipeline: a run without an executor refuses to invent stage output', async () => {
  const pipeline = createPipeline();
  const result = await pipeline.run({ corpus: CORPUS, maxRetries: 0 });
  assert.equal(result.stopped, 'extraction:error', 'no executor means no stage may be marked ok');
  assert.match(String(result.stages.find((s) => s.id === 'extraction').lastError), /stage executor/);
  assert.equal(pipeline.data.sources.length, 0, 'nothing may be fabricated without a real stage turn');
});

// ---------- apply() 的 DSH 接线（以最小 ctx 替身验证） ----------
function fakeCtx() {
  const sections = [];
  const tools = [];
  let service = null;
  const ctx = {
    provide: (n, v) => {
      service = v;
      return v;
    },
    systemPrompt: { section: (s) => sections.push(s) },
    tools: { register: (def) => (tools.push(def), () => {}) },
    reflect: { get: () => undefined },
  };
  return { ctx, sections, tools, service: () => service };
}

test('apply: publishes the service, the protocol section and the pipeline tool', () => {
  const { ctx, sections, tools, service } = fakeCtx();
  apply(ctx, {});
  const svc = service();
  for (const method of [
    'scorePath',
    'comparePaths',
    'verifyEvidenceSpan',
    'verifyOntologyName',
    'shouldProcess',
    'shouldDeleteEdge',
    'mergeSources',
    'rankCandidates',
    'planStages',
    'priorFor',
  ]) {
    assert.equal(typeof svc[method], 'function', `service must expose ${method}()`);
  }
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'deeproot-pipeline-protocol');
  assert.ok(sections[0].text.includes('weakest-link'));
  assert.equal(tools.length, 1, 'the execution consumer must be registered as a tool');
  assert.equal(tools[0].name, 'deeproot_pipeline');
  assert.equal(typeof tools[0].execute, 'function');
  assert.equal(typeof tools[0].output.render, 'function');
});

test('apply: the tool plans without an agent and refuses to run without one', async () => {
  const { ctx, tools } = fakeCtx();
  apply(ctx, {});
  const tool = tools[0];
  const planned = await tool.execute({ action: 'plan' }, { signal: new AbortController().signal });
  assert.deepEqual(planned.plan, planStages());
  assert.equal(planned.stages.length, 7);
  assert.ok(tool.output.render({ action: 'plan' }, planned)[0].text.includes('extraction'));
  await assert.rejects(tool.execute({ action: 'run', corpus: CORPUS }, {}), /owning agent session/);
});

// ---------- 真实 DSH Profile 运行时检查 ----------
export async function runtimeCheck(ctx, assert, _meta = {}) {
  const reflect = ctx && ctx.reflect;
  assert.ok(reflect && typeof reflect.get === 'function', 'ctx.reflect.get must be available');
  const service = reflect.get('deeproot-pipeline');
  assert.ok(service, 'deeproot-pipeline service must be provided');
  for (const method of ['scorePath', 'priorFor', 'verifyEvidenceSpan', 'verifyOntologyName', 'planStages', 'shouldProcess']) {
    assert.equal(typeof service[method], 'function', `service must expose ${method}()`);
  }

  // 1) 真实 prompt 组装中出现带前缀的协议 section
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = (assembled && assembled.sections) || [];
  const prefixed = sections.filter((s) => typeof s.name === 'string' && s.name.startsWith('deeproot-pipeline'));
  assert.equal(prefixed.length, 1, `exactly one prefixed protocol section, got ${prefixed.map((s) => s.name).join(',')}`);
  const proto = prefixed[0];
  assert.equal(proto.name, 'deeproot-pipeline-protocol');
  assert.equal(typeof proto.text, 'string');
  for (const key of ['weakest-link', 'status IS NULL', 'soft-archived', 'tolerant exact match', 'verbatim evidence span']) {
    assert.ok(proto.text.includes(key), `protocol must state "${key}"`);
  }
  for (const stageId of service.planStages()) {
    assert.ok(proto.text.includes(stageId), `protocol must mention stage "${stageId}"`);
  }

  // 2) 服务行为与默认不同：路径评分按声明的先验重算，证据校验逐条生效
  const path = service.scorePath(['chembl mechanism', 'chembl activity weak']);
  assert.equal(path.bucket, 'T4');
  const expected = service.priorFor('chembl mechanism').c * service.priorFor('chembl activity weak').c;
  assert.ok(Math.abs(path.score - expected) < 1e-12, `weakest-link score must equal ${expected}`);

  const good = service.verifyEvidenceSpan('opens depression', 'Fritillaria opens depression and resolves binding');
  assert.equal(good.ok, true);
  const bad = service.verifyEvidenceSpan('opens sadness', 'Fritillaria opens depression');
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'hallucinated evidence');

  // 3) 拒绝/缺失输入路径
  assert.throws(() => service.scorePath([]), /non-empty/);
  assert.throws(() => service.verifyOntologyName('x', null), /candidate array/);
  assert.equal(service.shouldProcess({ status: 'ok' }), false);
  assert.equal(service.shouldProcess({ status: null }), true);

  // 4) 执行消费者确实注册为工具，且 plan 路径真实走通（不发起模型请求）
  const tool = typeof ctx.tools.get === 'function' ? ctx.tools.get('deeproot_pipeline') : undefined;
  assert.ok(tool, 'deeproot_pipeline tool must be registered');
  const planned = await tool.execute({ action: 'plan' }, { signal: new AbortController().signal });
  assert.deepEqual(planned.plan, service.planStages());
  assert.equal(planned.stages.length, 7);
}