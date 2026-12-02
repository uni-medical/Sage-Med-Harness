// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  tokenize,
  rankResources,
  renderResourceBlock,
  createArtifactLedger,
  renderArtifactBlock,
  DEFAULT_RESOURCES,
} from './index.mjs';

const SERVICE_ID = 'biomniCtxMemService';
const RESOURCE_CONTEXT = 'biomniCtxMemResourceSubset';
const ARTIFACT_CONTEXT = 'biomniCtxMemArtifactLedger';

const RESOURCES = [
  { id: 'scanpy_cluster', kind: 'software', description: 'single cell clustering toolkit', keywords: ['scrna', 'cluster'] },
  { id: 'macs2_peaks', kind: 'software', description: 'ATAC peak calling', keywords: ['atac', 'peaks'] },
  { id: 'cellranger_count', kind: 'software', description: 'single cell count matrix', keywords: ['scrna', 'count'] },
  { id: 'clinvar_lookup', kind: 'database', description: 'clinical variant interpretations', keywords: ['variant', 'clinical'] },
  { id: 'primer_design', kind: 'function', description: 'design PCR primers for cloning', keywords: ['cloning', 'pcr'] },
  { id: 'unrelated_entry', kind: 'function', description: 'nothing relevant here', keywords: ['zzz'] },
];

function fakeHost() {
  const contexts = [];
  const provided = new Map();
  const handlers = new Map();
  const ctx = {
    systemPrompt: {
      context(spec) {
        contexts.push(spec);
        return () => {};
      },
    },
    provide(key, value) {
      provided.set(key, value);
    },
    on(event, handler) {
      handlers.set(event, handler);
      return () => {};
    },
  };
  return { ctx, contexts, provided, handlers };
}

function contextText(contexts, context, suffix) {
  const spec = contexts.find((entry) => entry.name.endsWith(suffix));
  return spec ? spec.text(context) : '';
}

test('tokenize lowercases, splits and drops stopwords', () => {
  assert.deepEqual(tokenize('The ATAC-seq peaks, and the CLUSTER!'), ['atac', 'seq', 'peaks', 'cluster']);
  assert.deepEqual(tokenize(''), []);
  assert.deepEqual(tokenize('a b c'), []);
});

test('tokenize rejects non-strings', () => {
  assert.throws(() => tokenize(42), TypeError);
  assert.throws(() => tokenize(null), TypeError);
});

test('rankResources returns relevant ids ordered by score', () => {
  const ranked = rankResources(RESOURCES, 'cluster single cell scrna');
  assert.equal(ranked[0].id, 'scanpy_cluster');
  assert.ok(ranked.every((r) => r.id !== 'unrelated_entry'));
  assert.ok(ranked[0].score > 0);
  assert.ok(ranked[0].matched.length >= 2);
});

test('rankResources is deterministic and tie-breaks by id', () => {
  const a = rankResources(RESOURCES, 'cloning primer');
  const b = rankResources(RESOURCES, 'cloning primer');
  assert.deepEqual(a, b);
  assert.equal(a[0].id, 'primer_design');
});

test('rankResources respects limit, empty query and minMatches', () => {
  assert.equal(rankResources(RESOURCES, 'atac peaks', { limit: 1 }).length, 1);
  assert.deepEqual(rankResources(RESOURCES, ''), []);
  assert.deepEqual(rankResources([], 'atac'), []);
  assert.deepEqual(rankResources(RESOURCES, 'atac', { limit: 0 }), []);
  // 单个通用词命中不足以触发选择：避免 "single" 之类的噪声注入。
  assert.deepEqual(rankResources(RESOURCES, 'clinical', { minMatches: 2 }), []);
  assert.equal(rankResources(RESOURCES, 'clinical', { minMatches: 1 }).length, 1);
});

test('rankResources caps the contribution of one category', () => {
  const uncapped = rankResources(RESOURCES, 'atac peaks single cell scrna', { kindQuota: 6 });
  assert.ok(uncapped.length >= 2);
  const capped = rankResources(RESOURCES, 'atac peaks single cell scrna', { kindQuota: 1 });
  assert.equal(capped.length, 1);
  assert.equal(capped[0].kind, 'software');
});

test('rankResources rejects malformed input', () => {
  assert.throws(() => rankResources('nope', 'q'), TypeError);
  assert.throws(() => rankResources(RESOURCES, 5), TypeError);
  assert.throws(() => rankResources([{ kind: 'x' }], 'q'), TypeError);
  assert.throws(() => rankResources(RESOURCES, 'q', { limit: -1 }), RangeError);
  assert.throws(() => rankResources(RESOURCES, 'q', { limit: 'many' }), TypeError);
  assert.throws(() => rankResources(RESOURCES, 'q', { minMatches: 0 }), RangeError);
});

test('renderResourceBlock emits only selected entries and honors maxChars', () => {
  const selected = rankResources(RESOURCES, 'atac peaks');
  const block = renderResourceBlock(RESOURCES, selected);
  assert.match(block, /^Selected resources \(1 of 6\):/);
  assert.match(block, /macs2_peaks/);
  assert.doesNotMatch(block, /unrelated_entry/);
  const tiny = renderResourceBlock(RESOURCES, selected, { maxChars: 5 });
  assert.equal(tiny, '');
});

test('artifact ledger produces stable paths and increments per stage', () => {
  const ledger = createArtifactLedger();
  const a = ledger.record({ stage: 'step-1', kind: 'code', label: 'load', content: 'import scanpy' });
  const b = ledger.record({ stage: 'step-1', kind: 'figure', label: 'umap', content: 'png-bytes' });
  const c = ledger.record({ stage: 'step-2', kind: 'log', content: 'done' });
  assert.equal(a.path, 'step-1/001-code-' + a.digest + '.py');
  assert.equal(b.path, 'step-1/002-figure-' + b.digest + '.png');
  assert.equal(c.path, 'step-2/001-log-' + c.digest + '.log');
  assert.match(a.digest, /^[0-9a-f]{8}$/);
  assert.equal(ledger.size(), 3);
  const again = createArtifactLedger();
  const a2 = again.record({ stage: 'step-1', kind: 'code', label: 'load', content: 'import scanpy' });
  assert.equal(a2.path, a.path);
});

test('artifact ledger filters and rejects bad input', () => {
  const ledger = createArtifactLedger();
  ledger.record({ stage: 's1', kind: 'code', content: 'x' });
  ledger.record({ stage: 's1', kind: 'log', content: 'y' });
  ledger.record({ stage: 's2', kind: 'code', content: 'z' });
  assert.equal(ledger.list({ stage: 's1' }).length, 2);
  assert.equal(ledger.list({ kind: 'code' }).length, 2);
  assert.equal(ledger.list({ stage: 's1', kind: 'log' }).length, 1);
  assert.throws(() => ledger.record({ stage: 's1', kind: 'video' }), RangeError);
  assert.throws(() => ledger.record({ stage: '   ', kind: 'code' }), TypeError);
  assert.throws(() => ledger.record({ stage: '../etc', kind: 'code' }), TypeError);
  assert.throws(() => ledger.record({ stage: 'a/b', kind: 'code' }), TypeError);
  assert.throws(() => ledger.record({ stage: '.hidden', kind: 'code' }), TypeError);
  assert.throws(() => ledger.record({ stage: 'ok', kind: 'code', content: 42 }), TypeError);
  assert.throws(() => ledger.record(null), TypeError);
});

test('renderArtifactBlock lists recorded paths', () => {
  const ledger = createArtifactLedger();
  ledger.record({ stage: 'step-1', kind: 'code', content: 'a' });
  ledger.record({ stage: 'step-2', kind: 'report', content: 'b' });
  const block = renderArtifactBlock(ledger.list());
  assert.match(block, /^Recorded artifacts \(2 of 2\):/);
  assert.match(block, /step-1\/001-code-/);
  assert.match(block, /step-2\/001-report-/);
  assert.equal(renderArtifactBlock([]), '');
  assert.throws(() => renderArtifactBlock('x'), TypeError);
});

test('apply registers prefixed contexts and exposes service', () => {
  const { ctx, contexts, provided } = fakeHost();
  const service = apply(ctx, { resources: RESOURCES, limit: 2 });
  assert.equal(contexts.length, 2);
  assert.ok(contexts.every((c) => c.name.startsWith('biomniCtxMem')));
  assert.ok(provided.has(SERVICE_ID));
  assert.equal(service.select('atac peaks')[0].id, 'macs2_peaks');
  assert.equal(contextText(contexts, undefined, 'ResourceSubset'), '');
  service.setQuery('cloning primer');
  const resourceText = contextText(contexts, undefined, 'ResourceSubset');
  assert.match(resourceText, /primer_design/);
  assert.doesNotMatch(resourceText, /macs2_peaks/);
  service.recordArtifact({ stage: 'step-1', kind: 'code', content: 'print(1)' });
  assert.match(contextText(contexts, undefined, 'ArtifactLedger'), /step-1\/001-code-/);
});

test('apply works without config and owns a default registry', () => {
  const { ctx, contexts } = fakeHost();
  const service = apply(ctx);
  assert.ok(service.resourceCount() >= 2);
  assert.ok(DEFAULT_RESOURCES.length >= 2);
  const selected = service.setQuery('atac peak calling single cell rna clustering variant primer');
  assert.ok(selected.length >= 2);
  for (const entry of selected) {
    assert.ok(entry.id.startsWith('biomni_'));
    assert.ok(entry.score > 0);
  }
  assert.match(contextText(contexts, undefined, 'ResourceSubset'), /^Selected resources \(\d+ of \d+\):/);
});

test('apply selects resources from the current agent user input', () => {
  const { ctx, contexts, handlers } = fakeHost();
  const service = apply(ctx, { resources: RESOURCES });
  const claimed = handlers.get('agent/inbox/claimed');
  const inserted = handlers.get('agent/inbox/inserted');
  assert.equal(typeof claimed, 'function');
  assert.equal(typeof inserted, 'function');

  const agent = { id: 'agent-a' };
  inserted({ agent, message: { source: { kind: 'user' }, content: [{ type: 'text', text: 'ATAC peak calling' }] } });
  const text = contextText(contexts, { agent }, 'ResourceSubset');
  assert.match(text, /macs2_peaks/);
  assert.doesNotMatch(text, /primer_design/);
  assert.equal(service.getQuery(), '');

  // 非用户来源（工具通知等）不得改写当前查询。
  const other = { id: 'agent-b' };
  claimed({ agent: other, message: { source: { kind: 'tool-jobs' }, content: 'cloning primer' } });
  assert.equal(contextText(contexts, { agent: other }, 'ResourceSubset'), '');
});

test('apply rejects missing systemPrompt and bad config', () => {
  assert.throws(() => apply({}, {}), TypeError);
  assert.throws(() => apply({ systemPrompt: {} }, {}), TypeError);
  assert.throws(() => apply({ systemPrompt: { context() {} } }, { resources: 'x' }), TypeError);
  assert.throws(() => apply({ systemPrompt: { context() {} } }, { limit: -3 }), RangeError);
});

test('exports name and inject contract', () => {
  assert.equal(name, 'biomni-context-budget-artifact-memory');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

function contextTextOf(assembly, pattern) {
  const found = (assembly && assembly.contexts ? assembly.contexts : []).find((entry) => pattern.test(String((entry && entry.name) || '')));
  return found ? String(found.text || '') : '';
}

function parseResourceLines(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const match = line.match(/^\s*-\s*\[([^\]]+)\]\s+(\S+)/);
    if (match) out.push({ kind: match[1].trim(), id: match[2].trim() });
  }
  return out;
}

function parseArtifactLines(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const match = line.match(/^\s*-\s+(\S+)\s*(?:\(.*\))?\s*$/);
    if (match) out.push(match[1]);
  }
  return out;
}

const RESOURCE_HEADER = /Selected resources \((\d+) of (\d+)\)/;
const ARTIFACT_HEADER = /Recorded artifacts \((\d+) of (\d+)\)/;
const BROAD_QUERY = 'atac peak calling single cell rna clustering variant primer';

/**
 * runtimeCheck：对已加载插件的真实宿主做行为断言。
 * 插件在 Profile 启动时已经 apply 过一次，这里只读取既有注册，绝不重复 apply
 * （重复 provide 会抛 "service has been registered"）。
 */
export async function runtimeCheck(ctx, assert, meta = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'real host ctx is required');
  if (meta.role !== undefined) assert.equal(meta.role, 'contextMemory', 'entry role must be contextMemory');
  const systemPrompt = ctx.systemPrompt;
  assert.ok(systemPrompt && typeof systemPrompt.assemble === 'function', 'real systemPrompt.assemble is required');

  const initial = await systemPrompt.assemble({});
  const names = (initial.contexts || []).map((entry) => String((entry && entry.name) || ''));
  assert.ok(names.includes(RESOURCE_CONTEXT), 'resource subset context is not registered: ' + names.join(', '));
  assert.ok(names.includes(ARTIFACT_CONTEXT), 'artifact ledger context is not registered: ' + names.join(', '));
  assert.notEqual(RESOURCE_CONTEXT, ARTIFACT_CONTEXT, 'the two contexts must be distinct');
  assert.equal(contextTextOf(initial, /resource/i), '', 'no resource may be injected before a query');

  const service = ctx.reflect.get(SERVICE_ID, false);
  assert.ok(service && typeof service === 'object', `service ${SERVICE_ID} must be provided by the plugin`);
  for (const method of ['setQuery', 'select', 'recordArtifact', 'listArtifacts', 'artifactCount']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }
  if (service.artifactCount() === 0) {
    assert.equal(contextTextOf(initial, /artifact/i), '', 'no artifact may be injected before a record');
  }

  // 机制 (1)：注册表按当前查询确定性选子集，只有子集进入 Prompt。
  const selected = await service.setQuery(BROAD_QUERY);
  assert.ok(Array.isArray(selected), 'setQuery must return the selected subset');
  assert.ok(selected.length >= 1, 'a common biomedical query must select registered resources');
  for (const entry of selected) {
    assert.ok(typeof entry.id === 'string' && entry.id !== '', 'selected entry needs a stable id');
    assert.ok(typeof entry.kind === 'string' && entry.kind !== '', 'selected entry needs a category');
    assert.ok(typeof entry.score === 'number' && entry.score > 0, 'selected entry needs a positive score');
  }
  assert.ok(selected.length <= 64, 'selection must respect the hard cap (64)');
  assert.deepEqual(await service.setQuery(BROAD_QUERY), selected, 'selection must be deterministic');
  assert.equal((await service.select(BROAD_QUERY, { limit: 1 })).length, 1, 'explicit limit must cap the subset');

  const resourceText = contextTextOf(await systemPrompt.assemble({}), /resource/i);
  const header = resourceText.match(RESOURCE_HEADER);
  assert.ok(header, 'selected subset must be rendered into the assembled prompt');
  const rendered = parseResourceLines(resourceText);
  assert.equal(Number(header[1]), rendered.length, 'header count must equal rendered lines');
  assert.ok(Number(header[2]) >= Math.max(2, rendered.length), 'registry total must be counted independently of the subset');
  assert.equal(Number(header[2]), service.resourceCount(), 'header total must equal the registry size');
  const selectedIds = new Set(selected.map((entry) => entry.id));
  for (const line of rendered) {
    assert.ok(selectedIds.has(line.id), 'rendered entry must belong to the selected subset: ' + line.id);
  }

  assert.deepEqual(await service.setQuery('zzqx unrelatedtoken'), [], 'an unrelated query must select nothing');
  assert.equal(contextTextOf(await systemPrompt.assemble({}), /resource/i), '', 'a stale selection must not leak');

  // 机制 (2)：产物按阶段登记，路径稳定，汇总进入第二个 Prompt context。
  const beforeCount = service.artifactCount();
  const stepBase = service.listArtifacts({ stage: 'acceptance-step' }).length;
  const stage2Base = service.listArtifacts({ stage: 'acceptance-stage2' }).length;
  const code = await service.recordArtifact({ stage: 'acceptance-step', kind: 'code', label: 'load', content: 'import scanpy as sc' });
  const figure = await service.recordArtifact({ stage: 'acceptance-step', kind: 'figure', content: 'png-bytes' });
  const log = await service.recordArtifact({ stage: 'acceptance-stage2', kind: 'log', content: 'done' });
  const seq = (base, offset) => String(base + offset).padStart(3, '0');
  assert.equal(code.path, `acceptance-step/${seq(stepBase, 1)}-code-${code.digest}.py`);
  assert.equal(figure.path, `acceptance-step/${seq(stepBase, 2)}-figure-${figure.digest}.png`);
  assert.equal(log.path, `acceptance-stage2/${seq(stage2Base, 1)}-log-${log.digest}.log`);
  for (const artifactPath of [code.path, figure.path, log.path]) {
    assert.ok(!artifactPath.startsWith('/'), 'artifact path must be relative: ' + artifactPath);
    assert.ok(!artifactPath.split('/').includes('..'), 'artifact path must not traverse: ' + artifactPath);
  }
  assert.equal((await service.listArtifacts({ stage: 'acceptance-step' })).length, stepBase + 2);
  assert.equal((await service.listArtifacts({ kind: 'figure' })).length, 1, 'kind filter must return the recorded figure');
  assert.equal(await service.artifactCount(), beforeCount + 3, 'artifact count must track the ledger');

  const dup1 = await service.recordArtifact({ stage: 'acceptance-dup', kind: 'code', label: 'same', content: 'identical body' });
  const dup2 = await service.recordArtifact({ stage: 'acceptance-dup', kind: 'code', label: 'same', content: 'identical body' });
  assert.equal(dup1.digest, dup2.digest, 'identical artifact input must hash identically');
  assert.equal(dup1.path, `acceptance-dup/001-code-${dup1.digest}.py`);
  assert.equal(dup2.path, `acceptance-dup/002-code-${dup2.digest}.py`);

  const artifactText = contextTextOf(await systemPrompt.assemble({}), /artifact/i);
  const artifactHeader = artifactText.match(ARTIFACT_HEADER);
  assert.ok(artifactHeader, 'recorded artifacts must be summarised in the assembled prompt');
  assert.equal(Number(artifactHeader[1]), parseArtifactLines(artifactText).length, 'artifact header count must equal rendered lines');
  assert.ok(Number(artifactHeader[2]) >= 3, 'artifact total must include the recorded entries');
  for (const artifactPath of [code.path, figure.path, log.path, dup1.path, dup2.path]) {
    assert.ok(artifactText.includes(artifactPath), 'recorded artifact path missing from prompt context: ' + artifactPath);
  }

  let rejectedKind = null;
  try {
    service.recordArtifact({ stage: 'acceptance-step', kind: 'video' });
  } catch (error) {
    rejectedKind = error;
  }
  assert.ok(rejectedKind && rejectedKind.name === 'RangeError', 'unsupported artifact kind must raise RangeError');

  let rejectedTraversal = null;
  try {
    service.recordArtifact({ stage: '../etc', kind: 'code' });
  } catch (error) {
    rejectedTraversal = error;
  }
  assert.ok(rejectedTraversal && rejectedTraversal.name === 'TypeError', 'path traversal stage must be rejected');

  let rejectedQuery = null;
  try {
    service.setQuery(123);
  } catch (error) {
    rejectedQuery = error;
  }
  assert.ok(rejectedQuery && rejectedQuery.name === 'TypeError', 'non-string query must be rejected');

  service.setQuery('');
  assert.equal(contextTextOf(await systemPrompt.assemble({}), /resource/i), '', 'query reset must clear the resource context');
}