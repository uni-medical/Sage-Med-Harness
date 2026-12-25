// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cosSimilarity,
  validateDocSet,
  rankDocumentVectors,
  retrieveTopDocument,
  injectionFromState
} from './index.mjs';

const docAlpha = { id: 'doc-a', content: 'FULL-DOC-A alpha' };
const docBeta = { id: 'doc-b', content: 'FULL-DOC-B beta' };
const docs = [docAlpha, docBeta];
const embed = async (texts) => texts.map((text) => [
  text.includes('alpha') ? 1 : 0,
  text.includes('beta') ? 1 : 0
]);

test('positive', async () => {
  const first = await retrieveTopDocument({ inputText: 'select alpha', docs, embed });
  assert.equal(first.status, 'ranked');
  assert.equal(first.selected.id, docAlpha.id);
  assert.equal(first.selected.content, docAlpha.content);
  assert.equal(first.selected.similarity, 1);
  assert.equal(first.ranking[0].id, docAlpha.id);
  assert.equal(
    injectionFromState({ enabled: true, status: first.status, selected: first.selected }),
    docAlpha.content
  );
  const second = await retrieveTopDocument({ inputText: 'select beta', docs, embed });
  assert.equal(second.status, 'ranked');
  assert.equal(second.selected.id, docBeta.id);
  assert.equal(
    injectionFromState({ enabled: true, status: second.status, selected: second.selected }),
    docBeta.content
  );
});

test('negative', async () => {
  assert.equal(
    injectionFromState({
      enabled: false,
      status: 'ranked',
      selected: { id: docAlpha.id, content: docAlpha.content }
    }),
    ''
  );
  const noDocs = await retrieveTopDocument({ inputText: 'select alpha', docs: [], embed });
  assert.equal(noDocs.status, 'no-docs');
  assert.equal(noDocs.selected, null);
  assert.equal(
    injectionFromState({ enabled: true, status: noDocs.status, selected: noDocs.selected }),
    ''
  );
  const noPrompt = await retrieveTopDocument({ inputText: '   ', docs, embed });
  assert.equal(noPrompt.status, 'no-prompt');
  assert.equal(noPrompt.selected, null);
  assert.equal(
    injectionFromState({ enabled: true, status: noPrompt.status, selected: noPrompt.selected }),
    ''
  );
  const noBackend = await retrieveTopDocument({ inputText: 'select alpha', docs, embed: null });
  assert.equal(noBackend.status, 'no-backend');
  assert.equal(noBackend.selected, null);
  assert.equal(
    injectionFromState({ enabled: true, status: noBackend.status, selected: noBackend.selected }),
    ''
  );
});

test('cosSimilarity validates vectors and computes cosine', () => {
  assert.equal(cosSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosSimilarity([1, 0], [-1, 0]), -1);
  assert.equal(cosSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosSimilarity([3, 4], [6, 8]), 1);
  assert.throws(() => cosSimilarity([1], [1, 0]), /length/);
  assert.throws(() => cosSimilarity([0, 0], [1, 0]), /zero-norm/);
  assert.throws(() => cosSimilarity([NaN, 0], [1, 0]), /finite/i);
});

test('rankDocumentVectors fails closed on ties', () => {
  const tied = [
    { id: 'one', content: 'ONE' },
    { id: 'two', content: 'TWO' }
  ];
  const result = rankDocumentVectors([1, 0], tied, [[1, 0], [1, 0]]);
  assert.equal(result.status, 'tie');
  assert.equal(result.selected, null);
  assert.equal(result.ranking.length, 2);
  assert.equal(
    injectionFromState({ enabled: true, status: result.status, selected: result.selected }),
    ''
  );
});

test('validateDocSet and embedding shape errors', async () => {
  assert.throws(() => validateDocSet(null), /array/);
  assert.throws(
    () => validateDocSet([
      { id: 'same', content: 'A' },
      { id: 'same', content: 'B' }
    ]),
    /unique/
  );
  assert.throws(() => validateDocSet([{ id: '', content: 'A' }]), /id/);
  assert.throws(() => validateDocSet([{ id: 'a', content: '   ' }]), /content/);
  assert.throws(
    () => rankDocumentVectors([1, 0], [{ id: 'a', content: 'A' }], []),
    /vectors/
  );
  let caught = null;
  try {
    await retrieveTopDocument({
      inputText: 'alpha',
      docs: [{ id: 'a', content: 'A' }],
      embed: async () => [[1, 0]]
    });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, 'malformed embedding output must throw');
  assert.ok(/one vector/.test(caught.message), 'embedding shape error message expected');
});

export async function runtimeCheck(ctx, assert) {
  const control = ctx.reflect.get('topSimilarityDocInjection');
  assert.ok(control, 'topSimilarityDocInjection service is not mounted');
  const unique = globalThis.crypto.randomUUID();
  const alpha = 'alpha-' + unique;
  const beta = 'beta-' + unique;
  const docs = [
    { id: 'doc-a-' + unique, content: 'FULL-DOC-A ' + alpha },
    { id: 'doc-b-' + unique, content: 'FULL-DOC-B ' + beta }
  ];
  const embed = async (texts) => texts.map((text) => [
    text.includes(alpha) ? 1 : 0,
    text.includes(beta) ? 1 : 0
  ]);
  const collectText = (assembly) => JSON.stringify([
    assembly?.contexts ?? [],
    assembly?.sections ?? []
  ]);
  try {
    control.clear();
    await control.configure({
      enabled: true,
      inputText: 'CALC ' + alpha,
      docs,
      embed
    });
    let state = control.getState();
    assert.equal(state.status, 'ranked', state.reason ?? 'expected ranked state');
    assert.equal(state.selected?.id, docs[0].id, 'wrong top document selected');
    const textWithAlpha = collectText(await ctx.systemPrompt.assemble({}));
    assert.ok(
      textWithAlpha.includes(docs[0].content),
      'top document full content was not injected'
    );
    assert.ok(
      !textWithAlpha.includes(docs[1].content),
      'non-top document must not be injected'
    );

    await control.setInputText('CALC ' + beta);
    state = control.getState();
    assert.equal(state.status, 'ranked', state.reason ?? 'expected ranked after input change');
    assert.equal(state.selected?.id, docs[1].id, 'top document did not change with input');
    const textWithBeta = collectText(await ctx.systemPrompt.assemble({}));
    assert.ok(
      textWithBeta.includes(docs[1].content),
      'new top document full content was not injected'
    );
    assert.ok(
      !textWithBeta.includes(docs[0].content),
      'previous document must be replaced, not merged'
    );

    await control.setEnabled(false);
    const disabledText = collectText(await ctx.systemPrompt.assemble({}));
    assert.ok(
      !disabledText.includes(docs[0].content) && !disabledText.includes(docs[1].content),
      'disabled control must not inject documents'
    );

    await control.configure({
      enabled: true,
      inputText: 'CALC ' + alpha,
      docs,
      embed: null
    });
    state = control.getState();
    assert.equal(state.status, 'no-backend', 'missing host backend must stop retrieval');
    const noBackendText = collectText(await ctx.systemPrompt.assemble({}));
    assert.ok(
      !noBackendText.includes(docs[0].content),
      'missing backend must not inject a document'
    );
  } finally {
    if (typeof control?.clear === 'function') {
      control.clear();
    }
  }
}
