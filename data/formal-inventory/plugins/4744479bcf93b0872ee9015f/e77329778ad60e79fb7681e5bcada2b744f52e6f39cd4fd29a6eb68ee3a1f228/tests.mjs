// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  tokenize,
  embedText,
  cosineSimilarity,
  chunkText,
  summarizeChunk,
  renderToolList,
  normalizeTools,
} from './index.mjs';

const SERVICE = 'chemcrow-rag-context';
const TOOL_SECTION = 'chemcrow-rag-context:tools';
const RAG_CONTEXT = 'chemcrow-rag-context:retrieval';

const PARAGRAPHS = [
  'The weather was mild in the laboratory. Thiourea organocatalysts accelerate Diels-Alder reactions.',
  'Chromophore absorption maxima were predicted by a random forest model trained on solvent descriptors.',
  'Laboratory glassware cleaning requires distilled water and a drying oven.',
];
const WEATHER_SENTENCE = 'The weather was mild in the laboratory.';
const THIOUREA_SENTENCE = 'Thiourea organocatalysts accelerate Diels-Alder reactions.';
const GLASSWARE_SENTENCE = 'Laboratory glassware cleaning requires distilled water and a drying oven.';

test('exports name and inject', () => {
  assert.equal(name, SERVICE);
  assert.deepEqual(inject, ['systemPrompt']);
});

test('tokenize lowercases and splits on non-alphanumerics', () => {
  assert.deepEqual(tokenize('Hello, World-42!'), ['hello', 'world', '42']);
});

test('tokenize rejects empty input', () => {
  assert.throws(() => tokenize(''), TypeError);
  assert.throws(() => tokenize('   '), TypeError);
  assert.throws(() => tokenize(42), TypeError);
});

test('embedText is deterministic and dimension-bounded', () => {
  const a = embedText('catalyst synthesis', 64);
  const b = embedText('catalyst synthesis', 64);
  assert.deepEqual([...a.entries()], [...b.entries()]);
  for (const k of a.keys()) assert.ok(k >= 0 && k < 64);
});

test('embedText rejects bad dim', () => {
  assert.throws(() => embedText('x', 0), TypeError);
  assert.throws(() => embedText('x', -3), TypeError);
  assert.throws(() => embedText('x', 1.5), TypeError);
});

test('cosineSimilarity of identical vectors is 1', () => {
  const v = embedText('thiourea organocatalyst', 128);
  assert.ok(Math.abs(cosineSimilarity(v, v) - 1) < 1e-9);
});

test('cosineSimilarity handles zero vectors and bad input', () => {
  assert.equal(cosineSimilarity(new Map(), new Map()), 0);
  assert.throws(() => cosineSimilarity({}, new Map()), TypeError);
});

test('chunkText splits paragraphs and respects maxChars', () => {
  const text = 'First paragraph here.\n\nSecond paragraph is a bit longer than the first one.';
  const chunks = chunkText(text, 30);
  assert.ok(chunks.length >= 2);
  for (const c of chunks) assert.ok(c.length <= 30);
});

test('chunkText hard-splits overlong sentences', () => {
  const long = 'a'.repeat(25);
  const chunks = chunkText(long, 10);
  assert.equal(chunks.length, 3);
  assert.equal(chunks.join(''), long);
});

test('chunkText rejects invalid input', () => {
  assert.throws(() => chunkText('', 10), TypeError);
  assert.throws(() => chunkText('abc', 0), TypeError);
});

test('summarizeChunk picks the query-relevant sentence', () => {
  const chunk = 'The weather is mild. Thiourea catalysts accelerate Diels-Alder reactions. Lunch is at noon.';
  const s = summarizeChunk(chunk, 'thiourea Diels-Alder catalyst', 200);
  assert.equal(s, 'Thiourea catalysts accelerate Diels-Alder reactions.');
});

test('summarizeChunk truncates to maxChars', () => {
  const chunk = 'alpha beta gamma delta epsilon zeta eta theta';
  const s = summarizeChunk(chunk, 'alpha', 10);
  assert.ok(s.length <= 10);
});

test('summarizeChunk rejects invalid input', () => {
  assert.throws(() => summarizeChunk('', 'q'), TypeError);
  assert.throws(() => summarizeChunk('c', ''), TypeError);
});

test('renderToolList renders name, description and input/output formats', () => {
  const text = renderToolList([
    { name: 'SMILES2Weight', description: 'compute the molecular weight', input: 'SMILES', output: 'g/mol' },
  ]);
  assert.ok(text.includes('SMILES2Weight'));
  assert.ok(text.includes('compute the molecular weight'));
  assert.ok(text.includes('SMILES') && text.includes('g/mol'));
  assert.equal(renderToolList([]), '');
  assert.equal(renderToolList(undefined), '');
});

test('normalizeTools rejects malformed inventories', () => {
  assert.throws(() => normalizeTools('nope'), TypeError);
  assert.throws(() => normalizeTools([null]), TypeError);
  assert.throws(() => normalizeTools([{}]), TypeError);
  const [tool] = normalizeTools([{ name: 'Name2SMILES' }]);
  assert.deepEqual(tool, { name: 'Name2SMILES', description: '', input: '', output: '' });
});

// A host-shaped fake for the packaged unit suite only: the real runtimeCheck
// below never builds one. assemble is async and resolves state-reading text,
// mirroring dsh-system-prompt.
function makeFakeCtx() {
  const sections = [];
  const contexts = [];
  const provided = new Map();
  return {
    sections,
    contexts,
    provided,
    systemPrompt: {
      section(entry) {
        sections.push(entry);
        return () => {};
      },
      context(entry) {
        contexts.push(entry);
        return () => {};
      },
      async assemble(context = {}) {
        return {
          sections: sections.map((s) => ({
            name: s.name,
            order: s.order,
            text: typeof s.text === 'function' ? s.text(context) : s.text,
          })),
          contexts: contexts.map((c) => ({
            name: c.name,
            order: c.order,
            text: typeof c.text === 'function' ? c.text(context) : c.text,
          })),
          variables: {},
          tools: [],
        };
      },
    },
    provide(key, value) {
      provided.set(key, value);
    },
    reflect: {
      get(key) {
        return provided.get(key);
      },
    },
  };
}

function retrievalEntries(assembly) {
  return (assembly.contexts || []).filter(
    (entry) => entry.name === RAG_CONTEXT && typeof entry.text === 'string' && entry.text.trim() !== ''
  );
}

test('apply registers the prefixed section and context with no config', async () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});
  assert.equal(ctx.sections.length, 1);
  assert.equal(ctx.sections[0].name, TOOL_SECTION);
  assert.equal(ctx.contexts.length, 1);
  assert.equal(ctx.contexts[0].name, RAG_CONTEXT);
  assert.equal(ctx.provided.get(SERVICE), svc, 'a runtime caller must reach the service by name');

  const assembly = await ctx.systemPrompt.assemble({});
  assert.equal(assembly.sections[0].text, '');
  assert.equal(retrievalEntries(assembly).length, 0);
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
  assert.throws(() => apply(null, {}), TypeError);
  assert.throws(() => apply({ systemPrompt: {} }, {}), TypeError);
});

test('runtime tool registration changes the assembled tool section', async () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});

  svc.setTools([{ name: 'SMILES2Weight', description: 'compute molecular weight', input: 'SMILES', output: 'g/mol' }]);
  let assembly = await ctx.systemPrompt.assemble({});
  const first = assembly.sections.find((s) => s.name === TOOL_SECTION);
  assert.ok(first.text.includes('SMILES2Weight'));
  assert.ok(first.text.includes('compute molecular weight'));
  assert.ok(first.text.includes('SMILES') && first.text.includes('g/mol'));

  svc.addTool({ name: 'ReactionPlanner', description: 'plan a multi-step route', input: 'SMILES', output: 'procedure' });
  assembly = await ctx.systemPrompt.assemble({});
  const toolSections = assembly.sections.filter((s) => s.name === TOOL_SECTION);
  assert.equal(toolSections.length, 1);
  assert.ok(toolSections[0].text.includes('SMILES2Weight'));
  assert.ok(toolSections[0].text.includes('ReactionPlanner'));
  assert.ok(toolSections[0].text.includes('procedure'));
  assert.notEqual(toolSections[0].text, first.text);
  assert.deepEqual(
    svc.listTools().map((t) => t.name),
    ['SMILES2Weight', 'ReactionPlanner']
  );
  assert.throws(() => svc.setTools([{ description: 'no name' }]), TypeError);
});

test('retrieval context is re-rendered from current state at assemble time', async () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});

  assert.equal(await svc.addDocument('paper', PARAGRAPHS.join('\n\n')), 3);
  let assembly = await ctx.systemPrompt.assemble({});
  assert.equal(retrievalEntries(assembly).length, 0, 'documents without a query must not inject context');

  svc.setQuery('thiourea Diels-Alder organocatalyst');
  assembly = await ctx.systemPrompt.assemble({});
  const first = retrievalEntries(assembly);
  assert.equal(first.length, 1, 'exactly one retrieval context entry');
  assert.ok(first[0].text.includes('[paper#0]'));
  assert.ok(first[0].text.includes(THIOUREA_SENTENCE));
  assert.ok(!first[0].text.includes(WEATHER_SENTENCE), 'summary keeps only the query-relevant sentence');

  svc.setQuery('weather was mild in the laboratory');
  assembly = await ctx.systemPrompt.assemble({});
  const second = retrievalEntries(assembly);
  assert.equal(second.length, 1);
  assert.ok(second[0].text.includes('[paper#0]'));
  assert.ok(second[0].text.includes(WEATHER_SENTENCE));
  assert.ok(!second[0].text.includes(THIOUREA_SENTENCE));
  assert.notEqual(second[0].text, first[0].text);
});

test('re-adding a document name replaces chunks instead of duplicating citations', async () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});
  svc.addDocument('chemcrow-lit', PARAGRAPHS.join('\n\n'));
  svc.addDocument('solvent-descriptors', PARAGRAPHS[1]);
  svc.addDocument('chemcrow-lit', PARAGRAPHS.join('\n\n'));
  assert.equal(svc.documentCount(), 2);
  assert.equal(svc.chunkCount(), 4);
  svc.setQuery('thiourea Diels-Alder organocatalyst');
  const text = retrievalEntries(await ctx.systemPrompt.assemble({}))[0].text;
  assert.equal(text.split('[chemcrow-lit#0]').length - 1, 1, 'a document name cites each chunk once');
});

test('retrieve returns top-k sorted by score', () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});
  svc.addDocument('a', 'chromophore absorption wavelength prediction.');
  svc.addDocument('b', 'random forest model training on solvent data.');
  const hits = svc.retrieve('chromophore absorption', 2);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].docName, 'a');
  assert.ok(hits[0].score >= hits[1].score);
  assert.ok(hits[0].summary.includes('chromophore absorption'));
  assert.throws(() => svc.retrieve('  '), TypeError);
  assert.throws(() => svc.retrieve('x', 0), TypeError);
});

test('service rejects invalid document input', () => {
  const svc = apply(makeFakeCtx(), {});
  assert.throws(() => svc.addDocument('', 'text'), TypeError);
  assert.throws(() => svc.addDocument('doc', ''), TypeError);
  assert.throws(() => svc.addDocument(42, 'text'), TypeError);
  assert.throws(() => svc.setQuery(''), TypeError);
  assert.throws(() => svc.setQuery('   '), TypeError);
});

/**
 * Host-facing self check. The DSH verification harness composes a real Profile
 * (the plugin is already applied there), installs it, and then hands the same
 * real app ctx to this function. It therefore must never re-run apply(): doing
 * so duplicates the prompt registrations and aborts the native contract. All
 * assertions below are made against the installed instance and the host's async
 * assemble().
 */
export async function runtimeCheck(ctx, assert, info) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real host ctx');
  assert.equal(typeof ctx.reflect?.get, 'function', 'the host must expose ctx.reflect.get');
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'the host must expose ctx.systemPrompt.assemble');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', 'the installed plugin must provide service ' + SERVICE);
  assert.equal(typeof service.addDocument, 'function', 'service.addDocument required');
  assert.equal(typeof service.setQuery, 'function', 'service.setQuery required');
  assert.equal(typeof service.setTools, 'function', 'service.setTools required: install patches pass no plugin config');

  service.reset();

  // Mechanism 1: tool inventory prompt section, driven at runtime.
  let assembly = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(assembly.sections), 'assemble must return sections');
  assert.ok(Array.isArray(assembly.contexts), 'assemble must return contexts');
  let toolSections = assembly.sections.filter((s) => s.name === TOOL_SECTION);
  assert.equal(toolSections.length, 1, 'tool section must be registered exactly once');
  assert.equal(String(toolSections[0].text), '', 'an empty inventory must not contribute prompt text');

  service.setTools([
    { name: 'SMILES2Weight', description: 'compute the molecular weight of a SMILES string', input: 'SMILES', output: 'g/mol' },
  ]);
  assembly = await ctx.systemPrompt.assemble({});
  toolSections = assembly.sections.filter((s) => s.name === TOOL_SECTION);
  assert.equal(toolSections.length, 1);
  const toolText1 = String(toolSections[0].text);
  assert.ok(toolText1.includes('SMILES2Weight'), 'tool name must reach the prompt');
  assert.ok(toolText1.includes('compute the molecular weight'), 'tool description must reach the prompt');
  assert.ok(toolText1.includes('SMILES') && toolText1.includes('g/mol'), 'input/output formats must reach the prompt');

  service.addTool({ name: 'ReactionPlanner', description: 'plan a multi-step synthesis route', input: 'SMILES', output: 'procedure' });
  assembly = await ctx.systemPrompt.assemble({});
  toolSections = assembly.sections.filter((s) => s.name === TOOL_SECTION);
  assert.equal(toolSections.length, 1, 'tool section must not be duplicated by runtime registration');
  const toolText2 = String(toolSections[0].text);
  assert.ok(toolText2.includes('ReactionPlanner'), 'newly registered tools must appear');
  assert.ok(toolText2.includes('procedure'));
  assert.notEqual(toolText2, toolText1, 'runtime registration must change the assembled section');

  // Mechanism 2: deterministic chunking, retrieval, query-relevant summary, citation.
  assert.equal(retrievalEntries(assembly).length, 0, 'no document/query state must not inject retrieval context');
  const chunks = service.addDocument('chemcrow-lit', PARAGRAPHS.join('\n\n'));
  assert.ok(typeof chunks === 'number' && chunks >= 3, 'documents must be split into multiple chunks');
  assembly = await ctx.systemPrompt.assemble({});
  assert.equal(retrievalEntries(assembly).length, 0, 'documents without a query must not inject retrieval context');

  service.setQuery('thiourea Diels-Alder organocatalyst');
  assembly = await ctx.systemPrompt.assemble({});
  let entries = retrievalEntries(assembly);
  assert.equal(entries.length, 1, 'one retrieval context entry per assembly');
  assert.ok(entries[0].text.includes('[chemcrow-lit#0]'), 'hits must carry [document#chunk] citations');
  assert.ok(entries[0].text.includes(THIOUREA_SENTENCE), 'summary must keep the query-relevant sentence');
  assert.ok(!entries[0].text.includes(WEATHER_SENTENCE), 'summary must not keep unrelated sentences');
  const queryA = entries[0].text;

  service.setQuery('weather was mild in the laboratory');
  assembly = await ctx.systemPrompt.assemble({});
  entries = retrievalEntries(assembly);
  assert.equal(entries.length, 1);
  assert.ok(entries[0].text.includes('[chemcrow-lit#0]'));
  assert.ok(entries[0].text.includes(WEATHER_SENTENCE), 'the same chunk must be summarized for the new query');
  assert.ok(!entries[0].text.includes(THIOUREA_SENTENCE));
  assert.notEqual(entries[0].text, queryA, 'a query change must change the assembled context');

  service.addDocument('solvent-descriptors', PARAGRAPHS[1]);
  service.setQuery('random forest solvent descriptors chromophore absorption');
  assembly = await ctx.systemPrompt.assemble({});
  entries = retrievalEntries(assembly);
  assert.equal(entries.length, 1);
  assert.ok(entries[0].text.includes('[solvent-descriptors#0]'), 'new documents must cite their own name immediately');
  assert.ok(entries[0].text.includes(PARAGRAPHS[1]));

  // Boundary inputs stay rejected with TypeError.
  for (const invalid of [() => service.addDocument('', 'x'), () => service.setQuery('   ')]) {
    let thrown = false;
    try {
      invalid();
    } catch (error) {
      thrown = error instanceof TypeError;
    }
    assert.ok(thrown, 'invalid document name or blank query must be rejected with TypeError');
  }
}