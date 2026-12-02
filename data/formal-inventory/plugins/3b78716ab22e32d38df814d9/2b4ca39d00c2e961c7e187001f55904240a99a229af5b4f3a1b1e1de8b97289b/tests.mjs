// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  tokenize,
  similarity,
  generalizeWorkflow,
  normalizeGoal,
  LayeredMemory,
  apply,
  claimedUserQuery,
  name,
  inject
} from './index.mjs';

const SERVICE = 'biomedagentLayeredMemory';
const SECTION = 'biomedagent-layered-memory';

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
});

test('tokenize drops stopwords and short tokens', () => {
  assert.deepEqual(tokenize('Align the reads to the genome'), ['align', 'reads', 'genome']);
  assert.deepEqual(tokenize(''), []);
  assert.throws(() => tokenize(42), TypeError);
});

test('similarity is bounded and symmetric-ish', () => {
  const s = similarity('align reads genome', 'align reads genome');
  assert.equal(s, 1);
  const z = similarity('align reads', 'cluster cells');
  assert.equal(z, 0);
  const mid = similarity('align reads genome', 'align reads');
  assert.ok(mid > 0 && mid < 1);
  assert.throws(() => similarity(null, 'x'), TypeError);
});

test('generalizeWorkflow replaces filenames and ids', () => {
  const out = generalizeWorkflow('run fastp on s1_R1.fq.gz and s2_R1.fq.gz then GATK12345');
  assert.match(out, /<FILE_1>/);
  assert.match(out, /<FILE_2>/);
  assert.match(out, /<ID_1>/);
  assert.doesNotMatch(out, /s1_R1\.fq\.gz/);
  assert.throws(() => generalizeWorkflow(1), TypeError);
});

test('normalizeGoal is order-insensitive', () => {
  assert.equal(normalizeGoal('call variants'), normalizeGoal('variants call'));
  assert.throws(() => normalizeGoal(''), TypeError);
});

test('IMF keeps fewer-step path for same generalized workflow', () => {
  const m = new LayeredMemory({ strategy: 'imf' });
  m.addPlanning({ query: 'align reads', workflow: ['a', 'b', 'c'], round: 1 });
  m.addPlanning({ query: 'align reads', workflow: ['a', 'b'], round: 2 });
  assert.equal(m.size('planning'), 1);
  const hits = m.retrieve('planning', 'align reads');
  assert.equal(hits[0].record.steps, 2);
});

test('IMF keys planning memories by the generalized task, not by workflow text', () => {
  const m = new LayeredMemory({ strategy: 'imf' });
  // Same task, different concrete file: the generalized task key must collapse.
  m.addPlanning({ query: 'align tumor_R1.fastq.gz to hg38', workflow: ['align a', 'sort b'], round: 1 });
  m.addPlanning({ query: 'align tumor_R2.fastq.gz to hg38', workflow: ['align a', 'sort b', 'mark c'], round: 2 });
  assert.equal(m.size('planning'), 1);
  // Different tasks that happen to share the same workflow text must not collapse.
  m.addPlanning({ query: 'call germline variants', workflow: ['align a', 'sort b'], round: 3 });
  assert.equal(m.size('planning'), 2);
});

test('CMA keeps all records', () => {
  const m = new LayeredMemory({ strategy: 'cma' });
  m.addPlanning({ query: 'align reads', workflow: ['a', 'b', 'c'], round: 1 });
  m.addPlanning({ query: 'align reads', workflow: ['a', 'b'], round: 2 });
  assert.equal(m.size('planning'), 2);
});

test('retrieve returns top-K sorted by score', () => {
  const m = new LayeredMemory({ topK: 2 });
  m.addTool({ tool: 'BWA', contribution: 'align reads to genome' });
  m.addTool({ tool: 'Bowtie2', contribution: 'align reads to reference genome' });
  m.addTool({ tool: 'Seurat', contribution: 'cluster single cells' });
  const hits = m.retrieve('tool', 'align reads genome');
  assert.equal(hits.length, 2);
  assert.equal(hits[0].record.query, 'BWA');
  assert.ok(hits[0].score >= hits[1].score);
  assert.equal(m.retrieve('tool', 'quantum chromodynamics lattice').length, 0);
});

test('coding memory matches by goal description not code text', () => {
  const m = new LayeredMemory();
  m.addCoding({ goal: 'call variants', code: 'gatk HaplotypeCaller(...)' });
  const hits = m.retrieve('coding', 'variants call');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].record.query, 'call variants');
  // A verbatim tool invocation must not retrieve the memory through its code text.
  assert.equal(m.retrieve('coding', 'HaplotypeCaller gatk sample.bam').length, 0);
});

test('cutoff validation', () => {
  assert.throws(() => new LayeredMemory({ cutoff: 0.1 }), RangeError);
  assert.throws(() => new LayeredMemory({ cutoff: 0.9 }), RangeError);
  const m = new LayeredMemory();
  assert.equal(m.setCutoff(0.4), 0.4);
  assert.equal(m.setCutoff(0.8), 0.8);
});

test('two-round tool retrieval pulls in seed dependencies', () => {
  const m = new LayeredMemory({ cutoff: 0.4 });
  const tools = [
    { name: 'BWA', description: 'align reads to genome', dependencies: ['samtools'] },
    { name: 'samtools', description: 'sort and index alignment' },
    { name: 'Seurat', description: 'cluster single cells' }
  ];
  const res = m.retrieveTools('align reads genome', tools);
  assert.ok(res.selected.includes('BWA'));
  assert.ok(res.seeds.includes('samtools'));
  assert.ok(!res.selected.includes('Seurat'));
});

test('default cutoff still recalls a seed with no lexical overlap', () => {
  const m = new LayeredMemory();
  const tools = [
    { name: 'BWA', description: 'align reads to the reference genome', dependencies: ['samtools'] },
    { name: 'samtools', description: 'sort alignment files by coordinate' },
    { name: 'Seurat', description: 'cluster single cells into clusters' }
  ];
  const res = m.retrieveTools('align reads to the reference genome', tools);
  assert.ok(res.selected.includes('BWA'));
  assert.ok(res.selected.includes('samtools'), 'seed must be recalled below the cutoff');
  assert.ok(res.dropped.includes('Seurat'));
});

test('invalid namespace rejected', () => {
  const m = new LayeredMemory();
  assert.throws(() => m.size('bogus'), TypeError);
  assert.throws(() => m.retrieve('bogus', 'x'), TypeError);
});

function fakeHost() {
  const sections = [];
  const listeners = [];
  const provided = new Map();
  const ctx = {
    systemPrompt: {
      section(spec) {
        sections.push(spec);
      },
      assemble() {
        return {
          sections: sections.map((s) => ({ name: s.name, text: typeof s.text === 'function' ? s.text() : s.text })),
          contexts: [],
          variables: {},
          tools: []
        };
      }
    },
    provide(n, v) {
      if (provided.has(n)) throw new Error(`service "${n}" has been registered`);
      provided.set(n, v);
      ctx[n] = v;
    },
    on(event, fn) {
      listeners.push({ event, fn });
    }
  };
  return { ctx, sections, listeners, provided };
}

test('apply registers a dynamic section that reflects state', () => {
  const { ctx, sections, provided } = fakeHost();
  const svc = apply(ctx, {});
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, SECTION);
  assert.equal(ctx.systemPrompt.assemble().sections[0].text, '');
  svc.addTool({ tool: 'BWA', contribution: 'align reads to genome' });
  svc.setQuery('align reads genome');
  const assembled = ctx.systemPrompt.assemble();
  assert.match(assembled.sections[0].text, /BWA/);
  assert.match(assembled.sections[0].text, /tool memory/);
  assert.equal(provided.get(SERVICE), svc);
});

test('re-applying reuses the live service instead of registering twice', () => {
  const { ctx, sections } = fakeHost();
  const first = apply(ctx, {});
  const second = apply(ctx, {});
  assert.equal(sections.length, 1);
  assert.equal(first, second);
});

test('pre-step derives the query from real user input and injects the memory', async () => {
  const { ctx, listeners } = fakeHost();
  const svc = apply(ctx, {});
  svc.addPlanning({
    query: 'align tumor_R1.fastq.gz to hg38',
    workflow: ['align tumor_R1.fastq.gz to hg38 with BWA', 'sort alignment with samtools'],
    round: 1
  });
  svc.addTool({ tool: 'BWA', contribution: 'align reads to the reference genome quartzite-tool-marker', round: 1 });

  const hook = listeners.find((l) => l.event === 'agent/pre-step');
  assert.ok(hook, 'the plugin must hook agent/pre-step');

  const userMessage = {
    id: 'u1',
    role: 'user',
    content: [{ type: 'text', text: 'Align tumor_R1.fastq.gz to hg38 with BWA, then sort it.' }],
    source: { kind: 'user' }
  };
  const decision = { kind: 'enter', messages: [userMessage] };
  const out = await hook.fn({ messages: [userMessage] }, async () => decision);
  assert.equal(out.kind, 'enter');
  assert.equal(out.messages.length, 2, 'the memory message must be appended to the claimed input');
  const injected = out.messages[1];
  assert.equal(injected.role, 'user');
  assert.notEqual(injected.source.kind, 'runtime-context', 'runtime-context messages are dropped by the native loop');
  const text = injected.content.map((b) => b.text).join('\n');
  assert.match(text, /quartzite-tool-marker/);
  assert.match(text, /samtools/);
  assert.match(text, /<FILE_1>/);
  assert.equal(svc.getQuery(), 'Align tumor_R1.fastq.gz to hg38 with BWA, then sort it.');
});

test('pre-step leaves steps without claimed user input untouched', async () => {
  const { ctx, listeners } = fakeHost();
  apply(ctx, {});
  const hook = listeners.find((l) => l.event === 'agent/pre-step');
  const decision = { kind: 'enter', messages: [] };
  const out = await hook.fn({ messages: [] }, async () => decision);
  assert.equal(out, decision);
});

test('claimedUserQuery only reads real user-sourced input', () => {
  assert.equal(claimedUserQuery(undefined), '');
  assert.equal(
    claimedUserQuery([{ role: 'user', content: 'hi', source: { kind: 'tool' } }]),
    ''
  );
  assert.equal(
    claimedUserQuery([{ role: 'user', content: [{ type: 'text', text: 'align reads' }], source: { kind: 'user' } }]),
    'align reads'
  );
});

export async function runtimeCheck(ctx, assert, meta = {}) {
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'ctx.systemPrompt.assemble required');
  if (meta.role !== undefined) {
    assert.equal(meta.role, 'contextMemory', 'runtimeCheck is only defined for the contextMemory role');
  }
  // The live host already installed the plugin: read the registered service
  // instead of calling apply() again (which would duplicate the prompt section).
  let svc;
  if (ctx.reflect && typeof ctx.reflect.get === 'function') {
    try {
      svc = ctx.reflect.get(SERVICE);
    } catch {
      svc = undefined;
    }
  }
  if (!svc && ctx[SERVICE]) svc = ctx[SERVICE];
  assert.ok(svc && typeof svc.setQuery === 'function', `live host must provide ${SERVICE}`);

  const sectionText = async () => {
    const assembly = await ctx.systemPrompt.assemble({});
    const sections = assembly && Array.isArray(assembly.sections) ? assembly.sections : [];
    const section = sections.find((s) => s && s.name === SECTION);
    assert.ok(section, 'system-prompt section registered');
    assert.equal(typeof section.text, 'string');
    return section.text;
  };

  try {
    svc.reset();
    assert.equal(await sectionText(), '', 'section is empty before a query is chosen');

    svc.addPlanning({
      query: 'align tumor_R1.fastq.gz to hg38',
      workflow: ['align tumor_R1.fastq.gz to hg38 with BWA', 'sort alignment with samtools'],
      round: 1
    });
    svc.addCoding({ goal: 'call germline variants', code: 'gatk HaplotypeCaller -R hg38.fa -I sample.bam' });
    svc.addTool({ tool: 'BWA', contribution: 'align reads to the reference genome' });
    assert.equal(await sectionText(), '', 'writes alone must not leak into the prompt');

    svc.setQuery('align tumor_R1.fastq.gz to hg38 and call germline variants');
    const injected = await sectionText();
    assert.match(injected, /planning memory/);
    assert.match(injected, /coding memory/);
    assert.match(injected, /tool memory/);
    assert.match(injected, /samtools/);
    assert.match(injected, /<FILE_1>/);
    assert.doesNotMatch(injected, /tumor_R1\.fastq\.gz/, 'concrete files are generalized');

    const hits = svc.retrieve('coding', 'variants call');
    assert.ok(Array.isArray(hits));
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].record.query, 'call germline variants');
    assert.equal(svc.retrieve('coding', 'HaplotypeCaller gatk sample.bam').length, 0, 'code text is not a retrieval surface');

    const tools = [
      { name: 'BWA', description: 'align reads to the reference genome', dependencies: ['samtools'] },
      { name: 'samtools', description: 'sort alignment files by coordinate' },
      { name: 'Seurat', description: 'cluster single cells into clusters' }
    ];
    const round = svc.retrieveTools('align reads to the reference genome', tools);
    assert.ok(round.selected.includes('BWA'));
    assert.ok(round.selected.includes('samtools'), 'seed dependency is recalled below the cutoff');
    assert.ok(round.dropped.includes('Seurat'));

    let threw = false;
    try {
      svc.retrieve('bogus', 'x');
    } catch (err) {
      threw = true;
      assert.ok(err instanceof TypeError);
    }
    assert.ok(threw, 'invalid namespace rejected');

    let cutoffThrew = false;
    try {
      svc.setCutoff(0.95);
    } catch (err) {
      cutoffThrew = true;
      assert.ok(err instanceof RangeError);
    }
    assert.ok(cutoffThrew, 'out-of-range cutoff rejected');

    const snap = svc.snapshot();
    assert.equal(snap.strategy, 'imf');
    assert.equal(snap.topK, 3);
    assert.equal(snap.sizes.planning, 1);
    assert.equal(snap.sizes.coding, 1);
    assert.equal(snap.sizes.tool, 1);
  } finally {
    // Leave the live profile exactly as it was found.
    if (typeof svc.reset === 'function') svc.reset();
    else svc.setQuery('');
  }
}