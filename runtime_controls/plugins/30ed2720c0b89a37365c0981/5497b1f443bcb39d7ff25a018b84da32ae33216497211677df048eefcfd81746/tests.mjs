// LOCKED: false
// LOCKED: false
// 确定性纯逻辑自测 + 真实宿主行为检查（runtimeCheck）。
// 纯函数用 node:test 覆盖；runtimeCheck 只对传入的真实 DSH 宿主断言，
// 不构造 fake ctx，不调用模型。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CATEGORIES,
  PREFIX,
  DOC_SECTION_NAME,
  IDEA_CONTEXT_NAME,
  LIBRARY_SERVICE,
  IDEAS_SERVICE,
  createDocLibrary,
  createIdeaSpace,
  renderDocSection,
  renderIdeaSection,
} from './index.mjs';

test('doc library adds and lists docs', () => {
  const lib = createDocLibrary();
  lib.addDoc({ title: 'TDC', body: 'dataset access', category: 'data-acquisition' });
  lib.addDoc({ title: 'ECFP4', body: 'morgan fingerprint', category: 'featurization', keywords: ['smiles'] });
  const docs = lib.listDocs();
  assert.equal(docs.length, 2);
  assert.equal(docs[0].title, 'TDC');
  assert.deepEqual(docs[1].keywords, ['smiles']);
});

test('doc library rejects invalid category', () => {
  const lib = createDocLibrary();
  assert.throws(() => lib.addDoc({ title: 'x', body: 'y', category: 'nope' }), RangeError);
});

test('doc library rejects empty title', () => {
  const lib = createDocLibrary();
  assert.throws(() => lib.addDoc({ title: '  ', body: 'y', category: 'featurization' }), TypeError);
});

test('doc library rejects duplicate id', () => {
  const lib = createDocLibrary();
  lib.addDoc({ id: 'a', title: 't', body: 'b', category: 'domain-model' });
  assert.throws(() => lib.addDoc({ id: 'a', title: 't2', body: 'b2', category: 'domain-model' }), /duplicate/);
});

test('doc search filters by category and keyword', () => {
  const lib = createDocLibrary();
  lib.addDoc({ title: 'ChemBERTa', body: 'small molecule model', category: 'domain-model', keywords: ['smiles'] });
  lib.addDoc({ title: 'ESM', body: 'protein sequence model', category: 'domain-model', keywords: ['protein'] });
  lib.addDoc({ title: 'RDKit', body: 'cheminformatics', category: 'featurization' });
  assert.equal(lib.searchDocs({ category: 'domain-model' }).length, 2);
  assert.equal(lib.searchDocs({ keywords: ['protein'] }).length, 1);
  assert.equal(lib.searchDocs({ category: 'featurization', keywords: ['protein'] }).length, 0);
  assert.equal(lib.searchDocs({ keywords: ['missing-term'] }).length, 0);
});

test('doc remove works', () => {
  const lib = createDocLibrary();
  const d = lib.addDoc({ title: 't', body: 'b', category: 'featurization' });
  assert.equal(lib.removeDoc(d.id), true);
  assert.equal(lib.removeDoc(d.id), false);
  assert.equal(lib.listDocs().length, 0);
});

test('idea space add and report success', () => {
  const space = createIdeaSpace();
  const idea = space.addIdea({ text: 'Random Forest with ECFP4' });
  assert.equal(idea.status, 'pending');
  assert.equal(idea.score, null);
  const updated = space.reportIdea(idea.id, { status: 'success', score: 0.92 });
  assert.equal(updated.status, 'success');
  assert.equal(updated.score, 0.92);
});

test('idea space rejects invalid report status', () => {
  const space = createIdeaSpace();
  const idea = space.addIdea({ text: 'x' });
  assert.throws(() => space.reportIdea(idea.id, { status: 'maybe' }), RangeError);
});

test('idea space rejects unknown id', () => {
  const space = createIdeaSpace();
  assert.throws(() => space.reportIdea('missing', { status: 'success' }), /unknown/);
});

test('idea space rejects empty text', () => {
  const space = createIdeaSpace();
  assert.throws(() => space.addIdea({ text: '   ' }), TypeError);
});

test('idea space prune removes failures only', () => {
  const space = createIdeaSpace();
  const a = space.addIdea({ text: 'a' });
  const b = space.addIdea({ text: 'b' });
  space.reportIdea(a.id, { status: 'failure' });
  space.reportIdea(b.id, { status: 'success', score: 0.5 });
  const removed = space.pruneIdeas();
  assert.deepEqual(removed, [a.id]);
  assert.equal(space.listIdeas().length, 1);
});

test('idea space bestIdea picks highest success score', () => {
  const space = createIdeaSpace();
  const a = space.addIdea({ text: 'a' });
  const b = space.addIdea({ text: 'b' });
  space.reportIdea(a.id, { status: 'success', score: 0.7 });
  space.reportIdea(b.id, { status: 'success', score: 0.9 });
  assert.equal(space.bestIdea().id, b.id);
});

test('renderDocSection groups by category in declared order', () => {
  const lib = createDocLibrary();
  lib.addDoc({ title: 'ESM', body: 'protein model', category: 'domain-model' });
  lib.addDoc({ title: 'TDC', body: 'data', category: 'data-acquisition' });
  lib.addDoc({ title: 'ECFP4', body: 'fp', category: 'featurization' });
  const text = renderDocSection(lib.listDocs());
  assert.match(text, /\[data-acquisition\]/);
  assert.match(text, /\[featurization\]/);
  assert.match(text, /TDC: data/);
  assert.ok(text.indexOf('[data-acquisition]') < text.indexOf('[featurization]'));
  assert.ok(text.indexOf('[featurization]') < text.indexOf('[domain-model]'));
});

test('renderIdeaSection shows status, score and note', () => {
  const space = createIdeaSpace();
  const a = space.addIdea({ text: 'rf' });
  space.reportIdea(a.id, { status: 'success', score: 0.8, note: 'ok' });
  const text = renderIdeaSection(space.listIdeas());
  assert.match(text, /\[success\]/);
  assert.match(text, /score=0.8/);
  assert.match(text, /\(ok\)/);
});

test('CATEGORIES and prompt names are stable and prefixed', () => {
  assert.deepEqual(CATEGORIES, ['data-acquisition', 'featurization', 'domain-model']);
  for (const promptName of [DOC_SECTION_NAME, IDEA_CONTEXT_NAME]) {
    assert.ok(promptName.startsWith(PREFIX));
  }
  assert.notEqual(DOC_SECTION_NAME, IDEA_CONTEXT_NAME);
  assert.equal(LIBRARY_SERVICE, 'drugagent-ctx-library');
  assert.equal(IDEAS_SERVICE, 'drugagent-ctx-ideas');
});

function assembleText(assembly) {
  const sections = (assembly && Array.isArray(assembly.sections) ? assembly.sections : [])
    .filter((entry) => typeof entry.name === 'string' && entry.name.startsWith(PREFIX));
  const contexts = (assembly && Array.isArray(assembly.contexts) ? assembly.contexts : [])
    .filter((entry) => typeof entry.name === 'string' && entry.name.startsWith(PREFIX));
  return {
    sections,
    contexts,
    text: [...sections, ...contexts].map((entry) => entry.text).join('\n'),
  };
}

export async function runtimeCheck(ctx, assert) {
  const lib = ctx.reflect.get(LIBRARY_SERVICE);
  const ideas = ctx.reflect.get(IDEAS_SERVICE);
  assert.ok(lib && typeof lib.addDoc === 'function' && typeof lib.searchDocs === 'function',
    'real host must expose the doc library service');
  assert.ok(ideas && typeof ideas.addIdea === 'function' && typeof ideas.reportIdea === 'function',
    'real host must expose the idea space service');

  const base = assembleText(await ctx.systemPrompt.assemble({}));
  assert.equal(base.sections.length, 1, 'exactly one prefixed prompt section');
  assert.equal(base.contexts.length, 1, 'exactly one prefixed prompt context');
  assert.equal(base.sections[0].name, DOC_SECTION_NAME);
  assert.equal(base.contexts[0].name, IDEA_CONTEXT_NAME);

  const nonce = globalThis.crypto.randomUUID().slice(0, 8);
  const doc = lib.addDoc({
    id: `rt-doc-${nonce}`,
    title: `RT Doc ${nonce}`,
    body: `runtime marker body ${nonce}`,
    category: 'featurization',
    keywords: [`rtmark${nonce}`],
  });
  const found = lib.searchDocs({ keywords: [`rtmark${nonce}`] });
  assert.equal(found.length, 1);
  assert.equal(found[0].id, doc.id);
  assert.equal(found[0].category, 'featurization');

  const idea = ideas.addIdea({ id: `rt-idea-${nonce}`, text: `runtime idea ${nonce}` });
  assert.equal(idea.status, 'pending');

  const withState = assembleText(await ctx.systemPrompt.assemble({}));
  assert.ok(withState.sections[0].text.includes(doc.title), 'new doc must appear in the next assemble');
  assert.ok(withState.sections[0].text.includes(doc.body));
  assert.ok(withState.contexts[0].text.includes(idea.text), 'new idea must appear in the next assemble');
  assert.ok(withState.contexts[0].text.includes('[pending]'));

  ideas.reportIdea(idea.id, { status: 'success', score: 0.42, note: `rt-note-${nonce}` });
  const reported = assembleText(await ctx.systemPrompt.assemble({}));
  const ideaLines = reported.contexts[0].text.split('\n').filter((line) => line.includes(idea.text));
  assert.equal(ideaLines.length, 1);
  assert.ok(ideaLines[0].includes('[success]'));
  assert.ok(ideaLines[0].includes('score=0.42'));
  assert.ok(ideaLines[0].includes(`(rt-note-${nonce})`));
  assert.equal(ideas.bestIdea().id, idea.id);

  assert.equal(lib.removeDoc(doc.id), true);
  assert.equal(lib.removeDoc(doc.id), false);
  const removed = assembleText(await ctx.systemPrompt.assemble({}));
  assert.equal(removed.text.includes(doc.title), false, 'removed doc must disappear from the next assemble');

  const docCount = lib.listDocs().length;
  const ideaCount = ideas.listIdeas().length;
  assert.throws(() => lib.addDoc({ title: 'x', body: 'y', category: 'bogus' }), RangeError);
  assert.throws(() => lib.addDoc({ title: '   ', body: 'y', category: 'featurization' }), TypeError);
  assert.throws(() => ideas.addIdea({ text: '   ' }), TypeError);
  assert.throws(() => ideas.reportIdea(idea.id, { status: 'maybe' }), RangeError);
  assert.throws(() => ideas.reportIdea(`rt-missing-${nonce}`, { status: 'success' }), Error);
  assert.equal(lib.listDocs().length, docCount, 'rejected writes must not change the library');
  assert.equal(ideas.listIdeas().length, ideaCount, 'rejected reports must not change the idea space');

  const stableA = assembleText(await ctx.systemPrompt.assemble({}));
  const stableB = assembleText(await ctx.systemPrompt.assemble({}));
  assert.equal(stableA.text, stableB.text, 'rendering must be deterministic without state changes');
}