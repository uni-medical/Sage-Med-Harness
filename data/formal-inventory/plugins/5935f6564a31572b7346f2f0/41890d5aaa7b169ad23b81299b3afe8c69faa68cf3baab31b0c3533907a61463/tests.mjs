// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateDiagram,
  validateDefinitions,
  extractSymbolTable,
  checkSymbolReuse,
  resolveSourceNode,
  renderSymbolSection,
  apply,
} from './index.mjs';

const goodDiagram = {
  nodes: [
    { id: 'n1', type: 'start_block', text: 'Referral', visual: { background: '#fff' } },
    { id: 'n2', type: 'criteria_block', text: 'FIT > 10', visual: { bold: true } },
    { id: 'n3', type: 'end_block', text: 'Colonoscopy', visual: {} },
  ],
  edges: [
    { from: 'n1', to: 'n2' },
    { from: 'n2', to: 'n3' },
  ],
};

const goodDefinitions = {
  libraryName: 'ColorectalPathway',
  version: '1.0.0',
  definitions: [
    { nodeId: 'n2', defineName: 'FITAboveTen', computable: true },
    { nodeId: 'n3', defineName: 'ColonoscopyAction', computable: true },
  ],
};

test('validateDiagram accepts a well-formed diagram', () => {
  const res = validateDiagram(goodDiagram);
  assert.equal(res.ok, true);
  assert.equal(res.value.nodes.length, 3);
  assert.equal(res.value.edges.length, 2);
});

test('validateDiagram rejects unknown edge endpoints', () => {
  const res = validateDiagram({
    nodes: [{ id: 'a', type: 'start_block', text: 'x' }],
    edges: [{ from: 'a', to: 'missing' }],
  });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('unknown node')));
});

test('validateDiagram rejects duplicate ids and aggregates per-node errors', () => {
  const res = validateDiagram({
    nodes: [
      { id: 'a', type: 'start_block', text: 'x' },
      { id: 'a', type: 'not_a_type', text: 'y' },
      { id: 'b', type: 'criteria_block', text: 42 },
      { id: 'c', type: 'not_a_node_type', text: 'z' },
    ],
    edges: [{ from: 'a', to: 'ghost' }],
  });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('duplicate')));
  // 重复 id 不得掩盖该节点的非法类型；错误必须一次性聚合。
  assert.ok(res.errors.some((e) => e.includes('type invalid')));
  assert.ok(res.errors.some((e) => e.includes('text must be a string')));
  assert.ok(res.errors.some((e) => e.includes('unknown node')));
  assert.ok(res.errors.length >= 4);
});

test('validateDiagram rejects non-object input', () => {
  assert.equal(validateDiagram(null).ok, false);
  assert.equal(validateDiagram([]).ok, false);
  assert.equal(validateDiagram('x').ok, false);
});

test('validateDefinitions accepts well-formed definitions', () => {
  const res = validateDefinitions(goodDefinitions);
  assert.equal(res.ok, true);
  assert.equal(res.value.definitions.length, 2);
});

test('validateDefinitions rejects duplicate defineName', () => {
  const res = validateDefinitions({
    libraryName: 'L',
    version: '1',
    definitions: [
      { nodeId: 'a', defineName: 'D' },
      { nodeId: 'b', defineName: 'D' },
    ],
  });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('defineName duplicate')));
});

test('validateDefinitions rejects missing library metadata', () => {
  const res = validateDefinitions({ definitions: [] });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('libraryName')));
  assert.ok(res.errors.some((e) => e.includes('version')));
});

test('validateDefinitions enforces reference integrity against known diagram nodes', () => {
  const res = validateDefinitions(
    {
      libraryName: 'L',
      version: '1',
      definitions: [{ nodeId: 'n9', defineName: 'D' }],
    },
    new Set(['n1', 'n2']),
  );
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('unknown node')));
  // 未提供已知节点时只做库内完整性校验。
  assert.equal(
    validateDefinitions({ libraryName: 'L', version: '1', definitions: [{ nodeId: 'n9', defineName: 'D' }] }).ok,
    true,
  );
});

test('extractSymbolTable produces stable digest and bindings', () => {
  const v = validateDefinitions(goodDefinitions);
  assert.equal(v.ok, true);
  const t1 = extractSymbolTable(v.value);
  const t2 = extractSymbolTable(v.value);
  assert.equal(t1.digest, t2.digest);
  assert.match(t1.digest, /^[0-9a-f]{64}$/);
  assert.equal(t1.bindings.length, 2);
  assert.equal(t1.bindings[0].nodeId, 'n2');
  assert.equal(t1.bindings[0].defineName, 'FITAboveTen');
});

test('extractSymbolTable digest changes when a binding changes', () => {
  const a = extractSymbolTable(validateDefinitions(goodDefinitions).value);
  const mutated = {
    ...goodDefinitions,
    definitions: [
      { nodeId: 'n2', defineName: 'FITAboveTen' },
      { nodeId: 'n3', defineName: 'DifferentName' },
    ],
  };
  const b = extractSymbolTable(validateDefinitions(mutated).value);
  assert.notEqual(a.digest, b.digest);
});

test('extractSymbolTable rejects malformed input', () => {
  assert.throws(() => extractSymbolTable(null), TypeError);
  assert.throws(() => extractSymbolTable({ libraryName: 'L' }), TypeError);
});

test('checkSymbolReuse accepts exact reuse', () => {
  const table = extractSymbolTable(validateDefinitions(goodDefinitions).value);
  const res = checkSymbolReuse(table, [
    { nodeId: 'n2', defineName: 'FITAboveTen' },
    { nodeId: 'n3', defineName: 'ColonoscopyAction' },
  ]);
  assert.equal(res.ok, true);
});

test('checkSymbolReuse rejects invented define names', () => {
  const table = extractSymbolTable(validateDefinitions(goodDefinitions).value);
  const res = checkSymbolReuse(table, [{ nodeId: 'n2', defineName: 'MadeUpName' }]);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('mismatch')));
});

test('checkSymbolReuse rejects unknown node ids', () => {
  const table = extractSymbolTable(validateDefinitions(goodDefinitions).value);
  const res = checkSymbolReuse(table, [{ nodeId: 'zzz', defineName: 'FITAboveTen' }]);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('not in symbol table')));
});

test('resolveSourceNode returns text and visual attributes', () => {
  const d = validateDiagram(goodDiagram).value;
  const res = resolveSourceNode(d, 'n2');
  assert.equal(res.ok, true);
  assert.equal(res.value.text, 'FIT > 10');
  assert.equal(res.value.type, 'criteria_block');
  assert.equal(res.value.visual.bold, true);
});

test('resolveSourceNode rejects unknown node', () => {
  const d = validateDiagram(goodDiagram).value;
  const res = resolveSourceNode(d, 'nope');
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('node not found')));
});

test('renderSymbolSection includes library, digest and bindings', () => {
  const table = extractSymbolTable(validateDefinitions(goodDefinitions).value);
  const text = renderSymbolSection(table);
  assert.ok(text.includes('Library: ColorectalPathway v1.0.0'));
  assert.ok(text.includes('n2 -> FITAboveTen'));
  assert.ok(text.includes(table.digest));
});

test('renderSymbolSection appends Phase 1 source text when a diagram is given', () => {
  const table = extractSymbolTable(validateDefinitions(goodDefinitions).value);
  const diagram = validateDiagram(goodDiagram).value;
  const text = renderSymbolSection(table, diagram);
  assert.ok(text.includes('Source text (Phase 1 back-reference):'));
  assert.ok(text.includes('- n2 | criteria_block | FIT > 10'));
  assert.ok(text.includes(table.digest));
});

/* ------------------------------------------------------------------ *
 * runtimeCheck：在真实 DSH Profile 中执行（宿主已安装本实例）
 * ------------------------------------------------------------------ */

export async function runtimeCheck(ctx, assert, options = {}) {
  // 原生自检只传 (ctx, assert)，不保证 role/entryId；行为断言不依赖它们。
  const service = ctx.reflect.get('pathwise-structured-context.context');
  assert.ok(service, 'context service must be provided');
  for (const method of ['registerDiagram', 'registerDefinitions', 'checkReuse', 'resolve', 'snapshot']) {
    assert.equal(typeof service[method], 'function', `service must expose ${method}`);
  }

  // 1) 未登记时，组装结果应包含“无符号表”的显式提示，而非编造符号。
  const emptyAssembly = await ctx.systemPrompt.assemble({});
  const emptySection = sectionText(emptyAssembly, 'pathwise-structured-context.symbols');
  assert.ok(
    typeof emptySection === 'string' && emptySection.includes('No upstream symbol table registered yet'),
    'expected empty-state notice before registration',
  );
  assert.equal(emptySection.includes('Library:'), false, 'empty state must not fabricate a library');
  assert.equal(service.snapshot().hasDiagram, false);
  assert.equal(service.snapshot().hasDefinitions, false);

  // 2) 非法 Phase 1 产物被拒绝，且不污染上下文（重复 id 也聚合类型错误）。
  const badDiagram = service.registerDiagram({
    nodes: [
      { id: 'a', type: 'start_block', text: 'x' },
      { id: 'a', type: 'not_a_node_type', text: 'y' },
    ],
    edges: [{ from: 'a', to: 'ghost' }],
  });
  assert.equal(badDiagram.ok, false);
  assert.ok(badDiagram.errors.some((e) => e.includes('duplicate')));
  assert.ok(badDiagram.errors.some((e) => e.includes('type invalid')));
  assert.ok(badDiagram.errors.some((e) => e.includes('unknown node')));
  assert.equal(service.snapshot().hasDiagram, false);

  // 3) 非法定义被拒绝且不生成符号表。
  const bad = service.registerDefinitions({ libraryName: 'L', version: '1', definitions: [{ nodeId: 'a' }] });
  assert.equal(bad.ok, false);
  assert.equal(service.snapshot().hasDefinitions, false);
  assert.equal(service.snapshot().symbolTable, null);
  const afterBad = sectionText(await ctx.systemPrompt.assemble({}), 'pathwise-structured-context.symbols');
  assert.ok(afterBad.includes('No upstream symbol table registered yet'));

  // 4) 登记合法产物后，prompt section 与动态 context 必须真实包含符号与源文本。
  const diagramRes = service.registerDiagram({
    nodes: [
      { id: 'n1', type: 'start_block', text: 'Referral' },
      { id: 'n2', type: 'criteria_block', text: 'FIT > 10', visual: { bold: true } },
      { id: 'n3', type: 'end_block', text: 'Colonoscopy referral', visual: { background: '#ff0000', uppercase: true } },
    ],
    edges: [
      { from: 'n1', to: 'n2' },
      { from: 'n2', to: 'n3' },
    ],
  });
  assert.equal(diagramRes.ok, true);

  // 定义库 nodeId 必须回指已登记图节点。
  const unknownDef = service.registerDefinitions({
    libraryName: 'RuntimeCheckLib',
    version: '0.0.1',
    definitions: [{ nodeId: 'nope', defineName: 'X' }],
  });
  assert.equal(unknownDef.ok, false);
  assert.ok(unknownDef.errors.some((e) => e.includes('unknown node')));

  const defRes = service.registerDefinitions({
    libraryName: 'RuntimeCheckLib',
    version: '0.0.1',
    definitions: [{ nodeId: 'n2', defineName: 'FITAboveTen' }],
  });
  assert.equal(defRes.ok, true);

  const after = await ctx.systemPrompt.assemble({});
  const afterSection = sectionText(after, 'pathwise-structured-context.symbols');
  assert.ok(afterSection.includes('RuntimeCheckLib'), 'library name must appear in assembled prompt');
  assert.ok(afterSection.includes(defRes.value.digest), 'digest must appear in assembled prompt');
  assert.ok(afterSection.includes('n2 -> FITAboveTen'), 'binding must appear in assembled prompt');
  assert.ok(afterSection.includes('FIT > 10'), 'source text back-reference must appear');
  const sourceMap = contextText(after, 'pathwise-structured-context.source-map');
  assert.ok(typeof sourceMap === 'string' && sourceMap.includes('n1 | start_block | Referral'));

  // 5) 非法重登记不得覆盖最近有效上下文。
  const rejected = service.registerDefinitions({
    libraryName: 'OverwriteAttempt',
    version: '9.9.9',
    definitions: [{ nodeId: 'n2' }],
  });
  assert.equal(rejected.ok, false);
  const afterReject = sectionText(await ctx.systemPrompt.assemble({}), 'pathwise-structured-context.symbols');
  assert.ok(afterReject.includes('RuntimeCheckLib'));
  assert.equal(afterReject.includes('OverwriteAttempt'), false);

  // 6) 符号复用核验：正确通过，编造名称被拒。
  assert.equal(service.checkReuse([{ nodeId: 'n2', defineName: 'FITAboveTen' }]).ok, true);
  assert.equal(service.checkReuse([{ nodeId: 'n2', defineName: 'Invented' }]).ok, false);

  // 7) 回指源表示（文本 + 视觉属性）。
  const resolved = service.resolve('n3');
  assert.equal(resolved.ok, true);
  assert.equal(resolved.value.text, 'Colonoscopy referral');
  assert.equal(resolved.value.visual.background, '#ff0000');
  assert.equal(resolved.value.visual.uppercase, true);
  assert.equal(service.resolve('missing').ok, false);
}

function sectionText(assembled, sectionName) {
  const hit = (assembled.sections ?? []).find((s) => s.name === sectionName);
  return hit && typeof hit.text === 'string' ? hit.text : '';
}

function contextText(assembled, contextName) {
  const hit = (assembled.contexts ?? []).find((c) => c.name === contextName);
  return hit && typeof hit.text === 'string' ? hit.text : '';
}