// LOCKED: false
// LOCKED: false
const PLUGIN_NAME = 'clh-retrieval-context';
const SECTION_NAME = 'clh-retrieval-context:guidance';
const CONTEXT_NAME = 'clh-retrieval-context:retrieved';
const DEFAULT_TOP_K = 10;
const DEFAULT_MAX_SNIPPETS = 8;

// ---------- pure logic ----------

function assertString(value, label) {
  if (typeof value !== 'string') {
    throw new TypeError(label + ' must be a string');
  }
}

function assertPositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(label + ' must be a positive integer');
  }
}

function tokenize(text) {
  assertString(text, 'text');
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

// ICD-10-CM chapter key: first three characters of the code, uppercased.
// e.g. 'A22.7' -> 'A22', 'T81.44' -> 'T81', 'I10' -> 'I10'.
function chapterKeyOf(code) {
  assertString(code, 'code');
  const cleaned = code.trim().toUpperCase();
  if (cleaned.length === 0) {
    throw new TypeError('code must not be empty');
  }
  if (!/^[A-Z][0-9A-Z]/.test(cleaned)) {
    throw new TypeError('code must start with a letter followed by an alphanumeric character');
  }
  return cleaned.slice(0, 3);
}

function buildIndex(terms) {
  if (!Array.isArray(terms)) {
    throw new TypeError('terms must be an array');
  }
  const entries = [];
  const df = new Map();
  for (const raw of terms) {
    if (raw === null || typeof raw !== 'object') {
      throw new TypeError('each term must be an object');
    }
    assertString(raw.term, 'term.term');
    assertString(raw.code, 'term.code');
    const tokens = tokenize(raw.term);
    if (tokens.length === 0) {
      throw new TypeError('term.term must contain at least one alphanumeric token');
    }
    const unique = new Set(tokens);
    for (const t of unique) {
      df.set(t, (df.get(t) || 0) + 1);
    }
    entries.push({ term: raw.term, code: raw.code, tokens, unique });
  }
  const n = entries.length;
  const idf = new Map();
  for (const [t, count] of df) {
    idf.set(t, Math.log((n + 1) / (count + 1)) + 1);
  }
  return { entries, idf, size: n };
}

function scoreEntry(queryTokens, entry, idf) {
  let score = 0;
  for (const t of queryTokens) {
    if (entry.unique.has(t)) {
      score += idf.get(t) || 0;
    }
  }
  return score;
}

function retrieveTerms(index, snippet, topK) {
  if (!index || !Array.isArray(index.entries)) {
    throw new TypeError('index must be built with buildIndex');
  }
  assertString(snippet, 'snippet');
  const k = topK === undefined ? DEFAULT_TOP_K : topK;
  assertPositiveInt(k, 'topK');
  const queryTokens = tokenize(snippet);
  if (queryTokens.length === 0) {
    return [];
  }
  const scored = [];
  for (const entry of index.entries) {
    const score = scoreEntry(queryTokens, entry, index.idf);
    if (score > 0) {
      scored.push({ term: entry.term, code: entry.code, score });
    }
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.term !== b.term) return a.term < b.term ? -1 : 1;
    return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
  });
  return scored.slice(0, k);
}

// Merge the top-k hits of every selected snippet, keeping the first occurrence.
function retrieveForSnippets(index, snippets, topK) {
  const merged = [];
  const seen = new Set();
  for (const snippet of snippets) {
    for (const hit of retrieveTerms(index, snippet, topK)) {
      const key = hit.term + '\u0000' + hit.code;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(hit);
      }
    }
  }
  return merged;
}

function selectChapters(codes, guidelines) {
  if (!Array.isArray(codes)) {
    throw new TypeError('codes must be an array');
  }
  if (guidelines === null || typeof guidelines !== 'object') {
    throw new TypeError('guidelines must be an object map');
  }
  const keys = new Set();
  for (const code of codes) {
    keys.add(chapterKeyOf(code));
  }
  const selected = [];
  for (const key of Array.from(keys).sort()) {
    if (Object.prototype.hasOwnProperty.call(guidelines, key)) {
      const text = guidelines[key];
      assertString(text, 'guidelines[' + key + ']');
      selected.push({ chapter: key, text });
    }
  }
  return selected;
}

function collectInstructionalNotes(codes, notes) {
  if (!Array.isArray(codes)) {
    throw new TypeError('codes must be an array');
  }
  if (notes === null || typeof notes !== 'object') {
    throw new TypeError('notes must be an object map');
  }
  const out = [];
  const seen = new Set();
  for (const code of codes) {
    assertString(code, 'code');
    const key = code.trim().toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (Object.prototype.hasOwnProperty.call(notes, key)) {
      const text = notes[key];
      assertString(text, 'notes[' + key + ']');
      out.push({ code: key, text });
    }
  }
  return out;
}

// Copy a plain string map so later mutation of the caller's object cannot
// silently change what the assembled prompt renders.
function normalizeStringMap(value, label) {
  if (value === undefined) {
    return {};
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(label + ' must be an object map');
  }
  const out = {};
  for (const key of Object.keys(value)) {
    assertString(value[key], label + '[' + key + ']');
    out[key] = value[key];
  }
  return out;
}

function renderContext(state) {
  if (state === null || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  const lines = [];
  lines.push('Retrieved coding context (lexical retrieval, not a clinical decision).');
  const snippets = Array.isArray(state.snippets) ? state.snippets : [];
  if (snippets.length > 0) {
    lines.push('Evidence snippets:');
    for (const s of snippets) {
      lines.push('- ' + s);
    }
  }
  const terms = Array.isArray(state.terms) ? state.terms : [];
  if (terms.length > 0) {
    lines.push('Candidate alphabetical index terms:');
    for (const t of terms) {
      lines.push('- ' + t.term + ' -> ' + t.code);
    }
  }
  const chapters = Array.isArray(state.chapters) ? state.chapters : [];
  if (chapters.length > 0) {
    lines.push('Relevant chapter guidelines:');
    for (const c of chapters) {
      lines.push('[' + c.chapter + '] ' + c.text);
    }
  }
  const notes = Array.isArray(state.instructionalNotes) ? state.instructionalNotes : [];
  if (notes.length > 0) {
    lines.push('Instructional notes:');
    for (const n of notes) {
      lines.push('[' + n.code + '] ' + n.text);
    }
  }
  if (lines.length === 1) {
    lines.push('(no retrieval context selected)');
  }
  return lines.join('\n');
}

// ---------- plugin ----------

function createState(config) {
  if (config !== undefined && config !== null && (typeof config !== 'object' || Array.isArray(config))) {
    throw new TypeError('config must be an object');
  }
  const cfg = config && typeof config === 'object' ? config : {};
  const topK = cfg.topK === undefined ? DEFAULT_TOP_K : cfg.topK;
  assertPositiveInt(topK, 'config.topK');
  const maxSnippets = cfg.maxSnippets === undefined ? DEFAULT_MAX_SNIPPETS : cfg.maxSnippets;
  assertPositiveInt(maxSnippets, 'config.maxSnippets');
  const terms = cfg.terms === undefined ? [] : cfg.terms;
  if (!Array.isArray(terms)) {
    throw new TypeError('config.terms must be an array');
  }
  const guidelines = normalizeStringMap(cfg.guidelines, 'config.guidelines');
  const instructionalNotes = normalizeStringMap(cfg.instructionalNotes, 'config.instructionalNotes');
  return {
    topK,
    maxSnippets,
    index: buildIndex(terms),
    guidelines,
    instructionalNotes,
    snippets: [],
    candidateCodes: [],
    terms: [],
    chapters: [],
    notes: [],
  };
}

function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const state = createState(config);

  const service = {
    /**
     * Host-callable resource loader. Generated installations mount the module
     * without config, so the alphabetical index, chapter guidelines and
     * instructional notes must be loadable at runtime; otherwise retrieval,
     * chapter selection and note collection would be permanently empty.
     */
    setResources(resources) {
      if (resources === null || typeof resources !== 'object' || Array.isArray(resources)) {
        throw new TypeError('resources must be an object');
      }
      const terms = resources.terms === undefined ? [] : resources.terms;
      // Validate everything before mutating state so a rejected call has no
      // partial effect on the rendered prompt.
      const nextIndex = buildIndex(terms);
      const nextGuidelines = normalizeStringMap(resources.guidelines, 'resources.guidelines');
      const nextNotes = normalizeStringMap(resources.instructionalNotes, 'resources.instructionalNotes');

      state.index = nextIndex;
      state.guidelines = nextGuidelines;
      state.instructionalNotes = nextNotes;
      state.terms = retrieveForSnippets(state.index, state.snippets, state.topK);
      state.chapters = selectChapters(state.candidateCodes, state.guidelines);
      state.notes = collectInstructionalNotes(state.candidateCodes, state.instructionalNotes);
      return service.snapshot();
    },
    setSnippets(snippets) {
      if (!Array.isArray(snippets)) {
        throw new TypeError('snippets must be an array');
      }
      for (const s of snippets) assertString(s, 'snippet');
      const limited = snippets.slice(0, state.maxSnippets).slice();
      state.snippets = limited;
      state.terms = retrieveForSnippets(state.index, state.snippets, state.topK);
      return state.terms.slice();
    },
    setCandidateCodes(codes) {
      if (!Array.isArray(codes)) {
        throw new TypeError('codes must be an array');
      }
      // chapterKeyOf validates every code (including empty/non-string) before
      // any state is replaced.
      const validated = codes.map((code) => {
        chapterKeyOf(code);
        return code;
      });
      const chapters = selectChapters(validated, state.guidelines);
      const notes = collectInstructionalNotes(validated, state.instructionalNotes);
      state.candidateCodes = validated;
      state.chapters = chapters;
      state.notes = notes;
      return { chapters: chapters.slice(), instructionalNotes: notes.slice() };
    },
    snapshot() {
      return {
        snippets: state.snippets.slice(),
        terms: state.terms.slice(),
        chapters: state.chapters.slice(),
        instructionalNotes: state.notes.slice(),
      };
    },
    render() {
      return renderContext(service.snapshot());
    },
  };

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 40,
      text: () => renderContext(service.snapshot()),
    });
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 41,
      text: () => renderContext(service.snapshot()),
    });
  }
  if (typeof ctx.provide === 'function') {
    ctx.provide('clhRetrievalContext', service);
  }
  return service;
}

export const name = PLUGIN_NAME;
export const inject = ['systemPrompt'];
export { apply };
export {
  buildIndex,
  retrieveTerms,
  selectChapters,
  collectInstructionalNotes,
  chapterKeyOf,
  tokenize,
  renderContext,
};