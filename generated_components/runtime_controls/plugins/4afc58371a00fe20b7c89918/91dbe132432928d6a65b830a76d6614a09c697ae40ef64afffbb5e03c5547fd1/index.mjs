// LOCKED: false
export const name = 'top-similarity-doc-injection';
export const inject = ['systemPrompt'];

const SERVICE_NAME = 'topSimilarityDocInjection';
const CONTEXT_NAME = 'topSimilarityDocInjection-top-doc';

export function cosSimilarity(vectorA, vectorB) {
  if (!Array.isArray(vectorA) || !Array.isArray(vectorB)) {
    throw new TypeError('cosSimilarity: vectors must be arrays');
  }
  if (vectorA.length === 0 || vectorA.length !== vectorB.length) {
    throw new RangeError('cosSimilarity: vector length must be positive and equal');
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < vectorA.length; index += 1) {
    const a = vectorA[index];
    const b = vectorB[index];
    if (typeof a !== 'number' || !Number.isFinite(a) || typeof b !== 'number' || !Number.isFinite(b)) {
      throw new TypeError('cosSimilarity: vector entries must be finite numbers');
    }
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  if (normA === 0 || normB === 0) {
    throw new RangeError('cosSimilarity: zero-norm vector has undefined cosine similarity');
  }
  const value = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.max(-1, Math.min(1, value));
}

export function validateDocSet(docs) {
  if (!Array.isArray(docs)) {
    throw new TypeError('validateDocSet: documents must be an array');
  }
  const seen = new Set();
  return docs.map((doc, index) => {
    if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
      throw new TypeError('validateDocSet: document ' + index + ' must be an object');
    }
    if (typeof doc.id !== 'string' || doc.id.trim() === '') {
      throw new TypeError('validateDocSet: document ' + index + ' requires non-empty id string');
    }
    if (seen.has(doc.id)) {
      throw new RangeError('validateDocSet: document id must be unique');
    }
    if (typeof doc.content !== 'string' || doc.content.trim() === '') {
      throw new TypeError('validateDocSet: document ' + doc.id + ' requires non-empty content string');
    }
    seen.add(doc.id);
    return { id: doc.id, content: doc.content };
  });
}

export function rankDocumentVectors(inputVector, docs, docVectors) {
  const normalized = validateDocSet(docs);
  if (normalized.length === 0) {
    return { status: 'no-docs', selected: null, ranking: [], reason: null };
  }
  if (!Array.isArray(docVectors) || docVectors.length !== normalized.length) {
    throw new RangeError('rankDocumentVectors: vectors must align with documents');
  }
  const ranking = normalized.map((doc, index) => ({
    id: doc.id,
    similarity: cosSimilarity(inputVector, docVectors[index])
  }));
  const sorted = ranking.slice().sort((left, right) => right.similarity - left.similarity);
  const best = sorted[0].similarity;
  const topItems = ranking.filter((item) => item.similarity === best);
  if (topItems.length !== 1) {
    return {
      status: 'tie',
      selected: null,
      ranking: sorted,
      reason: 'multiple documents share the highest cosine similarity'
    };
  }
  const top = topItems[0];
  const source = normalized.find((doc) => doc.id === top.id);
  return {
    status: 'ranked',
    selected: { id: source.id, content: source.content, similarity: top.similarity },
    ranking: sorted,
    reason: null
  };
}

export async function retrieveTopDocument(input = {}) {
  const inputText = input?.inputText;
  const docs = input?.docs;
  const embed = input?.embed;
  if (typeof inputText !== 'string' || inputText.trim() === '') {
    return { status: 'no-prompt', selected: null, ranking: [], reason: null };
  }
  if (!Array.isArray(docs) || docs.length === 0) {
    return { status: 'no-docs', selected: null, ranking: [], reason: null };
  }
  if (typeof embed !== 'function') {
    return {
      status: 'no-backend',
      selected: null,
      ranking: [],
      reason: 'host embedding backend is required'
    };
  }
  const normalized = validateDocSet(docs);
  const texts = [inputText].concat(normalized.map((doc) => doc.content));
  const vectors = await embed(texts);
  if (!Array.isArray(vectors) || vectors.length !== texts.length) {
    throw new RangeError('retrieveTopDocument: embedding backend must return one vector per input text');
  }
  return rankDocumentVectors(vectors[0], normalized, vectors.slice(1));
}

export function injectionFromState(state) {
  if (state === null || state === undefined || state.enabled !== true) {
    return '';
  }
  if (state.status !== 'ranked' || state.selected === null || state.selected === undefined) {
    return '';
  }
  if (typeof state.selected.content !== 'string') {
    return '';
  }
  return state.selected.content;
}

export function apply(ctx, config = {}) {
  let enabled = false;
  let inputText = '';
  let docs = [];
  let embed = null;
  let selected = null;
  let ranking = [];
  let status = 'disabled';
  let reason = null;
  let revision = 0;

  const snapshot = () => ({
    enabled,
    hasInputText: typeof inputText === 'string' && inputText.trim() !== '',
    documentCount: docs.length,
    hasEmbed: typeof embed === 'function',
    status,
    selected: selected === null
      ? null
      : { id: selected.id, content: selected.content, similarity: selected.similarity },
    ranking: ranking.map((item) => ({ id: item.id, similarity: item.similarity })),
    reason
  });

  const fail = (message) => {
    selected = null;
    ranking = [];
    status = 'error';
    reason = message;
    return snapshot();
  };

  const configure = async (patch = {}) => {
    const nextRevision = revision + 1;
    revision = nextRevision;
    selected = null;
    ranking = [];
    status = 'pending';
    reason = null;
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
      return fail('configure expects an object');
    }
    const nextEnabled = 'enabled' in patch ? patch.enabled : enabled;
    if (typeof nextEnabled !== 'boolean') {
      return fail('configure: enabled must be a boolean');
    }
    enabled = nextEnabled;
    const nextInput = 'inputText' in patch ? patch.inputText : inputText;
    if (typeof nextInput !== 'string') {
      return fail('configure: inputText must be a string');
    }
    inputText = nextInput;
    const nextDocs = 'docs' in patch ? patch.docs : docs;
    if (!Array.isArray(nextDocs)) {
      return fail('configure: docs must be an array');
    }
    const nextEmbed = 'embed' in patch ? patch.embed : embed;
    if (nextEmbed !== null && nextEmbed !== undefined && typeof nextEmbed !== 'function') {
      return fail('configure: embed must be a function or null');
    }
    embed = typeof nextEmbed === 'function' ? nextEmbed : null;
    let normalized;
    try {
      normalized = validateDocSet(nextDocs);
    } catch (error) {
      return fail(String(error?.message ?? error));
    }
    docs = normalized;
    if (!enabled) {
      status = 'disabled';
      reason = null;
      return snapshot();
    }
    if (inputText.trim() === '') {
      status = 'no-prompt';
      reason = null;
      return snapshot();
    }
    if (docs.length === 0) {
      status = 'no-docs';
      reason = null;
      return snapshot();
    }
    if (embed === null) {
      status = 'no-backend';
      reason = 'host embedding backend is required';
      return snapshot();
    }
    let result;
    try {
      result = await retrieveTopDocument({ inputText, docs, embed });
    } catch (error) {
      if (revision !== nextRevision) {
        return snapshot();
      }
      return fail(String(error?.message ?? error));
    }
    if (revision !== nextRevision) {
      return snapshot();
    }
    ranking = result.ranking ?? [];
    selected = result.selected ?? null;
    status = result.status;
    reason = result.reason ?? null;
    return snapshot();
  };

  const setInputText = (value) => configure({ inputText: value });
  const setDocs = (value) => configure({ docs: value });
  const setEnabled = (value) => configure({ enabled: value });

  const clear = () => {
    revision += 1;
    enabled = false;
    inputText = '';
    docs = [];
    embed = null;
    selected = null;
    ranking = [];
    status = 'disabled';
    reason = null;
    return snapshot();
  };

  const service = {
    configure,
    setInputText,
    setDocs,
    setEnabled,
    getState: snapshot,
    clear
  };

  const order = typeof config?.order === 'number' ? config.order : 900;
  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order,
    text: () => injectionFromState({ enabled, status, selected })
  });
  ctx.provide(SERVICE_NAME, service);
}
