// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, name, inject, __internals } from './index.mjs';

const { createTemplateLibrary, createToolOcean, tokenize, overlapScore } = __internals;

const PREFIX = 'labosMem:';
const SERVICE = 'labosMemService';

test('exports name and inject', () => {
  assert.equal(name, 'labos-context-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('tokenize drops short tokens and lowercases', () => {
  assert.deepEqual(tokenize('CRISPR a NK-cell killing'), ['crispr', 'nk', 'cell', 'killing']);
});

test('overlapScore returns 0 for empty query', () => {
  assert.equal(overlapScore([], ['a', 'b']), 0);
});

test('overlapScore computes fraction of query tokens present', () => {
  assert.equal(overlapScore(['a', 'b', 'c'], ['a', 'c', 'd']), 2 / 3);
});

test('template register validates inputs', () => {
  const lib = createTemplateLibrary();
  assert.throws(() => lib.register(null), TypeError);
  assert.throws(() => lib.register({ signature: '', title: 't', steps: ['s'] }), TypeError);
  assert.throws(() => lib.register({ signature: 'sig', title: 't', steps: [] }), TypeError);
  assert.throws(() => lib.register({ signature: 'sig', title: 't', steps: ['s'], tags: 'x' }), TypeError);
});

test('template register creates version 1 and updates to version 2', () => {
  const lib = createTemplateLibrary();
  const a = lib.register({ signature: 'nk-screen', title: 'NK screen', steps: ['load', 'rank'], tags: ['NK'] });
  assert.equal(a.version, 1);
  assert.deepEqual(a.tags, ['nk']);
  lib.recordHit('nk-screen');
  const b = lib.register({ signature: 'nk-screen', title: 'NK screen v2', steps: ['load', 'rank', 'validate'] });
  assert.equal(b.version, 2);
  assert.equal(b.id, a.id);
  assert.equal(b.hits, 1);
  assert.equal(lib.size(), 1);
});

test('template search ranks by token overlap and respects tags', () => {
  const lib = createTemplateLibrary();
  lib.register({ signature: 'nk-screen', title: 'NK killing screen', steps: ['load data'], tags: ['immunology'] });
  lib.register({ signature: 'fusion', title: 'cell fusion assay', steps: ['transfect'], tags: ['imaging'] });
  const hits = lib.search('NK killing');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].signature, 'nk-screen');
  assert.ok(hits[0].score > 0);
  const tagged = lib.search('cell fusion', { tags: ['imaging'] });
  assert.equal(tagged.length, 1);
  assert.equal(tagged[0].signature, 'fusion');
  const none = lib.search('cell fusion', { tags: ['immunology'] });
  assert.equal(none.length, 0);
});

test('template recordHit increments and remove deletes', () => {
  const lib = createTemplateLibrary();
  lib.register({ signature: 's', title: 't', steps: ['a'] });
  assert.equal(lib.recordHit('s').hits, 1);
  assert.equal(lib.recordHit('s').hits, 2);
  assert.equal(lib.recordHit('missing'), null);
  assert.equal(lib.remove('s'), true);
  assert.equal(lib.get('s'), null);
});

test('tool ocean register validates kind and state', () => {
  const ocean = createToolOcean();
  assert.throws(() => ocean.register({ name: 'x', kind: 'unknown' }), TypeError);
  assert.throws(() => ocean.register({ name: 'x', kind: 'tool', state: 'bogus' }), TypeError);
  assert.throws(() => ocean.register({ name: '', kind: 'tool' }), TypeError);
});

test('tool ocean register defaults to candidate and normalizes capabilities', () => {
  const ocean = createToolOcean();
  const t = ocean.register({ name: 'Survival', kind: 'API', capabilities: ['TCGA', 'tcga'] });
  assert.equal(t.kind, 'api');
  assert.equal(t.state, 'candidate');
  assert.deepEqual(t.capabilities, ['tcga']);
  assert.equal(t.uses, 0);
});

test('tool ocean search excludes rejected and filters by kind', () => {
  const ocean = createToolOcean();
  const a = ocean.register({ name: 'enrich', kind: 'code', capabilities: ['pathway'] });
  const b = ocean.register({ name: 'pathway db', kind: 'database', capabilities: ['pathway'] });
  ocean.setState(b.id, 'rejected');
  const hits = ocean.search('pathway');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, a.id);
  const byKind = ocean.search('pathway', { kind: 'database' });
  assert.equal(byKind.length, 0);
});

test('tool ocean setState and recordUse update records', () => {
  const ocean = createToolOcean();
  const t = ocean.register({ name: 'x', kind: 'tool' });
  assert.equal(ocean.setState(t.id, 'integrated').state, 'integrated');
  assert.equal(ocean.recordUse(t.id).uses, 1);
  // 缺失 id 返回 null；已存在资源的非法目标状态抛 TypeError（两者是不同契约）。
  assert.equal(ocean.setState('missing-id', 'tested'), null);
  assert.equal(ocean.recordUse('missing-id'), null);
  assert.throws(() => ocean.setState(t.id, 'nope'), TypeError);
  assert.equal(ocean.remove(t.id), true);
  assert.equal(ocean.get(t.id), null);
});

test('apply registers prefixed sections and reflects updates in assembled text', () => {
  const sections = [];
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
    provide: (k, v) => {
      provided[k] = v;
    },
  };
  const svc = apply(fakeCtx, {});
  assert.equal(sections.length, 2);
  assert.equal(contexts.length, 2);
  assert.ok(sections.every((s) => s.name.startsWith(PREFIX)));
  assert.ok(contexts.every((c) => c.name.startsWith(PREFIX)));
  assert.ok(provided[SERVICE]);

  const before = sections[0].text();
  assert.match(before, /empty/);
  svc.templateLibrary.register({ signature: 'sig-a', title: 'Alpha workflow', steps: ['step one'] });
  const after = sections[0].text();
  assert.notEqual(before, after);
  assert.match(after, /sig-a/);
  assert.match(after, /Alpha workflow/);

  const toolBefore = sections[1].text();
  assert.match(toolBefore, /empty/);
  svc.toolOcean.register({ name: 'Ranker', kind: 'code', capabilities: ['ranking'] });
  const toolAfter = sections[1].text();
  assert.notEqual(toolBefore, toolAfter);
  assert.match(toolAfter, /Ranker/);
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
  assert.throws(() => apply(null, {}), TypeError);
});

function pluginParts(assembly) {
  const sections = (assembly?.sections ?? []).filter(
    (s) => typeof s.name === 'string' && s.name.startsWith(PREFIX),
  );
  const contexts = (assembly?.contexts ?? []).filter(
    (c) => typeof c.name === 'string' && c.name.startsWith(PREFIX),
  );
  return { sections, contexts };
}

function byMarker(parts, marker) {
  return [...parts.sections, ...parts.contexts].find(
    (entry) => typeof entry.text === 'string' && entry.text.includes(marker),
  );
}

/**
 * 在真实 DSH Profile 中执行：使用宿主已安装的实例（经 ctx.reflect 读取），
 * 不再次 apply、不创建假 ctx；状态变化必须反映到 await assemble 后的文本。
 * role 由独立检查传入；宿主 native self-check 以 {} 调用，因此缺省时不做角色断言。
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx && typeof ctx === 'object', '需要真实 DSH ctx');
  if (role !== undefined) assert.equal(role, 'contextMemory', '角色应为 contextMemory');
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', '需要真实 systemPrompt.assemble');

  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc === 'object', `已安装插件须发布 ${SERVICE}`);
  assert.ok(svc.templateLibrary && typeof svc.templateLibrary.register === 'function', 'Template Library 服务缺失');
  assert.ok(svc.toolOcean && typeof svc.toolOcean.register === 'function', 'Tool Ocean 服务缺失');

  const lib = svc.templateLibrary;
  const ocean = svc.toolOcean;
  assert.equal(lib.size(), 0, '全新 Profile 中模板库应为空');
  assert.equal(ocean.size(), 0, '全新 Profile 中 Tool Ocean 应为空');

  // 1) 空状态注入真实出现。
  const empty = await ctx.systemPrompt.assemble({});
  const emptyParts = pluginParts(empty);
  assert.ok(emptyParts.sections.length >= 2, `须注册至少两个 ${PREFIX} 段落`);
  const emptyTpl = byMarker(emptyParts, 'Template Library');
  const emptyTool = byMarker(emptyParts, 'Tool Ocean');
  assert.ok(emptyTpl && emptyTpl.text.includes('empty'), '空模板库应渲染空状态');
  assert.ok(emptyTool && emptyTool.text.includes('empty'), '空 Tool Ocean 应渲染空状态');

  // 2) 模板注册 → 命中 → 同签名动态更新（覆盖而非新增，id/hits 保留）。
  const v1 = lib.register({
    signature: 'runtime-check-signature',
    title: 'Runtime Check Template',
    steps: ['observe', 'verify'],
    tags: ['Runtime'],
  });
  assert.equal(v1.version, 1);
  assert.deepEqual(v1.tags, ['runtime']);
  assert.equal(lib.recordHit('runtime-check-signature').hits, 1);
  assert.equal(lib.recordHit('runtime-check-signature').hits, 2);
  const v2 = lib.register({
    signature: 'runtime-check-signature',
    title: 'Runtime Check Template refined',
    steps: ['observe', 'verify', 'record'],
  });
  assert.equal(v2.version, 2);
  assert.equal(v2.id, v1.id);
  assert.equal(v2.hits, 2);
  assert.equal(lib.size(), 1);

  // 3) Tool Ocean：注册、拒绝项、状态流转与使用计数。
  const code = ocean.register({ name: 'RuntimeCheckTool', kind: 'code', capabilities: ['Runtime', 'runtime'] });
  assert.equal(code.kind, 'code');
  assert.equal(code.state, 'candidate');
  assert.deepEqual(code.capabilities, ['runtime']);
  const rejected = ocean.register({ name: 'RuntimeRejectedTool', kind: 'database', capabilities: ['runtime'] });
  assert.equal(ocean.setState(rejected.id, 'rejected').state, 'rejected');
  assert.equal(ocean.setState(code.id, 'tested').state, 'tested');
  assert.equal(ocean.setState(code.id, 'integrated').state, 'integrated');
  assert.equal(ocean.recordUse(code.id).uses, 1);
  assert.equal(ocean.search('runtime').length, 1, 'rejected 资源不得出现在检索结果中');

  // 4) assemble 每次重算：最新标题/版本/命中/状态/计数可见，rejected 不可见。
  const after = await ctx.systemPrompt.assemble({});
  const afterParts = pluginParts(after);
  const tplText = byMarker(afterParts, 'Template Library')?.text ?? '';
  const toolText = byMarker(afterParts, 'Tool Ocean')?.text ?? '';
  assert.ok(tplText.includes('Runtime Check Template refined'), '注入内容应反映动态更新后的标题');
  assert.match(tplText, /\bv2\b/);
  assert.match(tplText, /hits\s*=\s*2\b/);
  assert.ok(tplText.includes('runtime-check-signature'), '注入内容应包含模板签名');
  assert.ok(toolText.includes('RuntimeCheckTool'), '注入内容应包含已注册工具');
  assert.ok(toolText.includes('integrated'), '注入内容应反映 integrated 状态');
  assert.match(toolText, /uses\s*=\s*1\b/);
  assert.ok(!toolText.includes('RuntimeRejectedTool'), 'rejected 资源不得注入上下文');
  assert.equal(afterParts.contexts.length, 2, '实时上下文通道应有 2 条 labosMem: 注册');
  for (const c of afterParts.contexts) {
    assert.ok(
      c.text.includes('Template Library') || c.text.includes('Tool Ocean'),
      'context 通道内容应是模板库或工具库摘要',
    );
    assert.ok(!c.text.includes('RuntimeRejectedTool'), 'rejected 资源不得出现在 context 通道');
  }
  const names = [...afterParts.sections, ...afterParts.contexts].map((e) => e.name);
  assert.equal(new Set(names).size, names.length, '系统提示注册名不得重复');

  // 5) 拒绝与缺失输入路径。
  assert.throws(() => lib.register({ signature: '', title: 'x', steps: ['y'] }), TypeError);
  assert.throws(() => lib.register({ signature: 's', title: 'x', steps: [] }), TypeError);
  assert.throws(() => lib.search(''), TypeError);
  assert.throws(() => ocean.register({ name: 'bad', kind: 'not-a-kind' }), TypeError);
  assert.throws(() => ocean.setState(code.id, 'nope'), TypeError);
  assert.equal(lib.get('missing-signature'), null);
  assert.equal(lib.recordHit('missing-signature'), null);
  assert.equal(ocean.get('missing-id'), null);
  assert.equal(ocean.recordUse('missing-id'), null);

  // 6) 再次 assemble 必须反映真实状态变化（动态而非一次性快照）。
  lib.recordHit('runtime-check-signature');
  const next = await ctx.systemPrompt.assemble({});
  const nextTpl = byMarker(pluginParts(next), 'Template Library')?.text ?? '';
  assert.match(nextTpl, /hits\s*=\s*3\b/);
  assert.notEqual(nextTpl, tplText, '状态变化后再次 assemble 的段落文本必须变化');

  lib.remove('runtime-check-signature');
  const final = await ctx.systemPrompt.assemble({});
  const finalTpl = byMarker(pluginParts(final), 'Template Library')?.text ?? '';
  assert.ok(!finalTpl.includes('runtime-check-signature'), '已移除模板不得继续注入');
}