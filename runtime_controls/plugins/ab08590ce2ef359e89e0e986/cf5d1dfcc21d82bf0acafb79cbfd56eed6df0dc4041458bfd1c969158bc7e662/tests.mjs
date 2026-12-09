// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSectionedReport,
  splitForParallelProcessing,
  retrieveAtGranularity,
  layeredRetrieve,
  buildRollingSummary,
  renderLayeredContext,
  createMemoryStore,
  apply,
  name,
  inject,
} from './index.mjs';

const sample = {
  title: 'Demo',
  sections: [
    {
      heading: 'Data Collection',
      outline: ['Gather RNA-seq data', 'Gather scRNA-seq data'],
      steps: ['Download GSE205492', 'Download GSE21122'],
      details: ['Use FastQC for QC', 'Use Seurat for scRNA-seq QC'],
      results: ['Collected 80 cases'],
    },
    {
      heading: 'Differential Expression',
      outline: ['Identify DEGs'],
      steps: ['Run DESeq2'],
      details: ['Use DESeq2 with default settings'],
      results: ['Found 120 DEGs'],
    },
  ],
};

test('buildSectionedReport normalizes and assigns ids', () => {
  const r = buildSectionedReport(sample);
  assert.equal(r.sections.length, 2);
  assert.equal(r.sections[0].id, 'bioresearcherSectionedMemory-sec-0');
  assert.equal(r.sections[1].heading, 'Differential Expression');
  assert.ok(r.totalSize > 0);
});

test('buildSectionedReport rejects empty sections', () => {
  assert.throws(() => buildSectionedReport({ sections: [] }), /non-empty/);
  assert.throws(() => buildSectionedReport({}), /non-empty/);
  assert.throws(() => buildSectionedReport(null), /object/);
});

test('buildSectionedReport rejects missing heading', () => {
  assert.throws(() => buildSectionedReport({ sections: [{ outline: [] }] }), /heading/);
});

test('splitForParallelProcessing isolates sections', () => {
  const r = buildSectionedReport(sample);
  const units = splitForParallelProcessing(r);
  assert.equal(units.length, 2);
  assert.deepEqual(units[0].payload.outline, ['Gather RNA-seq data', 'Gather scRNA-seq data']);
  assert.equal(units[1].payload.heading, 'Differential Expression');
});

test('retrieveAtGranularity headings matches', () => {
  const r = buildSectionedReport(sample);
  const hits = retrieveAtGranularity(r, 'headings', 'differential');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].sectionId, 'bioresearcherSectionedMemory-sec-1');
});

test('retrieveAtGranularity outlines matches', () => {
  const r = buildSectionedReport(sample);
  const hits = retrieveAtGranularity(r, 'outlines', 'scrna');
  assert.equal(hits.length, 1);
  assert.match(hits[0].text, /scRNA-seq/);
});

test('retrieveAtGranularity details matches', () => {
  const r = buildSectionedReport(sample);
  const hits = retrieveAtGranularity(r, 'details', 'deseq2');
  assert.equal(hits.length, 1);
  assert.match(hits[0].text, /DESeq2/);
});

test('retrieveAtGranularity rejects bad granularity', () => {
  const r = buildSectionedReport(sample);
  assert.throws(() => retrieveAtGranularity(r, 'bogus', 'x'), /granularity/);
});

test('layeredRetrieve respects maxFragments', () => {
  const r = buildSectionedReport(sample);
  const res = layeredRetrieve(r, '', { maxFragments: 2 });
  assert.ok(res.totalFragments <= 2);
  assert.equal(res.layers[0].granularity, 'headings');
});

test('buildRollingSummary keeps recent', () => {
  const s = buildRollingSummary(['a', 'b', 'c', 'd'], { keep: 2 });
  assert.match(s, /\[1\] c/);
  assert.match(s, /\[2\] d/);
  assert.doesNotMatch(s, /\[1\] a/);
});

test('buildRollingSummary rejects non-array', () => {
  assert.throws(() => buildRollingSummary('x'), /array/);
});

test('renderLayeredContext formats layers', () => {
  const r = buildSectionedReport(sample);
  const res = layeredRetrieve(r, 'deseq2');
  const text = renderLayeredContext(res);
  assert.match(text, /## details/);
  assert.match(text, /DESeq2/);
});

test('createMemoryStore tracks reports and summaries', () => {
  const store = createMemoryStore();
  const r = buildSectionedReport(sample);
  store.addReport('r1', r);
  assert.deepEqual(store.listReports(), ['r1']);
  store.addSummary('first');
  store.addSummary('second');
  assert.equal(store.getSummaries().length, 2);
  assert.match(store.rollingContext(1), /second/);
});

test('plugin exports name and inject', () => {
  assert.equal(name, 'bioresearcher-sectioned-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('apply registers prefixed sections and contexts', () => {
  const sections = [];
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
    provide: (k, v) => { provided[k] = v; },
  };
  const svc = apply(fakeCtx, {});
  assert.equal(sections.length, 1);
  assert.equal(contexts.length, 1);
  assert.ok(sections[0].name.startsWith('bioresearcherSectionedMemory:'));
  assert.ok(contexts[0].name.startsWith('bioresearcherSectionedMemory:'));
  assert.ok(provided['bioresearcherSectionedMemoryService']);
  const r = buildSectionedReport(sample);
  svc.addReport('r1', r);
  svc.addSummary('done section 1');
  const text = sections[0].text();
  assert.match(text, /r1/);
  assert.match(text, /done section 1/);
});

test('addReport rejects a report without sections and stores an isolated copy', () => {
  const store = createMemoryStore();
  assert.throws(() => store.addReport('bad', { sections: [] }), /non-empty/);
  assert.throws(() => store.addReport('bad', {}), /non-empty/);
  assert.throws(() => store.addReport('', sample), /report id/);
  assert.deepEqual(store.listReports(), []);

  const input = { title: 'Demo', sections: [{ heading: 'Only Section', outline: ['outline line'], steps: [], details: [], results: [] }] };
  store.addReport('r1', input);
  const stored = store.getReport('r1');
  assert.equal(stored.sections[0].id, 'bioresearcherSectionedMemory-sec-0');
  // The store keeps its own normalized copy: mutating the caller's object later
  // must not rewrite the stored memory unit.
  input.sections[0].heading = 'Mutated';
  input.sections[0].outline.push('leaked');
  assert.equal(store.getReport('r1').sections[0].heading, 'Only Section');
  assert.deepEqual(store.getReport('r1').sections[0].outline, ['outline line']);
});

// ---------------------------------------------------------------------------
// Native-profile self-check
//
// The Probe Profile already loads this Plugin through its patch, so `apply` has
// run once and the service is published. The self-check must therefore read the
// installed instance through the real service registry — never call apply(ctx)
// again, which would duplicate the provide/registration and abort the probe.
// ---------------------------------------------------------------------------

const PREFIX = 'bioresearcherSectionedMemory';
const SERVICE_NAME = `${PREFIX}Service`;
const GRANULARITIES = ['headings', 'outlines', 'details'];
const SELF_CHECK_SECTIONS = [
  {
    heading: 'Alpha Data Collection',
    outline: ['Collect bulk RNA-seq cohort'],
    steps: ['Download GSE21122 series matrix'],
    details: ['FastQC quality control with Phred 30 threshold'],
    results: ['Collected 80 primary cases'],
  },
  {
    heading: 'Beta Differential Expression',
    outline: ['Identify DEGs with DESeq2'],
    steps: ['Run DESeq2 on raw counts'],
    details: ['Apply Benjamini-Hochberg correction'],
    results: ['Found 120 DEGs'],
  },
  {
    heading: 'Delta Radiotherapy Response',
    outline: ['Assess radiosensitivity with clonogenic assays'],
    steps: ['Fit surviving fraction curves'],
    details: ['Normalise to untreated controls'],
    results: ['Two radiosensitive clusters'],
  },
];

/** The service the Profile actually composed, resolved through the host registry. */
function resolveInstalledService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context, not a stub');
  const reflect = ctx.reflect;
  assert.ok(reflect && typeof reflect.get === 'function', 'the real host must expose ctx.reflect.get');
  let service = reflect.get(SERVICE_NAME);
  if (!service && reflect.props && typeof reflect.props === 'object') {
    // Tolerate only a renamed registration of the same real service value; never
    // enumerate the symbol-keyed implementation store.
    for (const key of Object.keys(reflect.props)) {
      if (!/sectioned.*memor|memor.*sectioned/i.test(key)) continue;
      const candidate = reflect.get(key);
      if (candidate && typeof candidate === 'object') { service = candidate; break; }
    }
  }
  return service;
}

function assembledText(assembly) {
  const parts = [];
  for (const section of (assembly && assembly.sections) || []) {
    if (section && typeof section.text === 'string') parts.push(section.text);
  }
  for (const context of (assembly && assembly.contexts) || []) {
    if (context && typeof context.text === 'string') parts.push(context.text);
  }
  return parts.join('\n');
}

function prefixedNames(assembly, kind) {
  return ((assembly && assembly[kind]) || []).filter(
    (entry) => entry && typeof entry.name === 'string' && entry.name.startsWith(PREFIX),
  );
}

function countIn(text, needle) {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

function flattenLayers(layered) {
  const flat = [];
  for (const layer of layered.layers) {
    for (const fragment of layer.fragments) flat.push({ granularity: layer.granularity, fragment });
  }
  return flat;
}

export async function runtimeCheck(ctx, assert, helpers = {}) {
  const { entryId, role } = helpers ?? {};
  if (role !== undefined) {
    assert.equal(role, 'contextMemory', 'this Plugin is a contextMemory mechanism');
  }
  if (entryId !== undefined) {
    assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be a non-empty string when supplied');
  }
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context, not a stub');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'the host must provide the real systemPrompt registry');

  const service = resolveInstalledService(ctx, assert);
  assert.ok(service && typeof service === 'object', `the installed Profile must publish ${SERVICE_NAME}`);
  for (const method of ['addReport', 'getReport', 'listReports', 'addSummary', 'getSummaries', 'retrieve', 'rollingContext']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method}() must be callable`);
  }

  const nonce = Math.random().toString(36).slice(2, 8).toUpperCase();
  const tag = `selfcheck-${nonce}`;
  const mainId = `${tag}-main`;
  const otherId = `${tag}-other`;
  const headings = SELF_CHECK_SECTIONS.map((section) => section.heading);

  const baseline = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(!baseline.includes(mainId), 'the baseline prompt must not already contain this check\'s report');

  const beforeReports = service.listReports();
  const beforeSummaries = service.getSummaries().length;

  // ---- Structured sectioned memory: one report, sections kept as units.
  service.addReport(mainId, { title: `${tag} main`, sections: SELF_CHECK_SECTIONS });
  assert.ok(service.listReports().includes(mainId), 'listReports must expose the stored report id');
  for (const id of beforeReports) {
    assert.ok(service.listReports().includes(id), 'storing a report must not drop an existing report');
  }
  const stored = service.getReport(mainId);
  assert.ok(stored && Array.isArray(stored.sections), 'the stored report must expose its sections');
  assert.equal(stored.sections.length, SELF_CHECK_SECTIONS.length, 'every section must be stored');
  SELF_CHECK_SECTIONS.forEach((expected, index) => {
    const actual = JSON.stringify(stored.sections[index] || {});
    assert.ok(actual.includes(expected.heading), `section ${index} must keep its heading`);
    for (const line of [expected.outline[0], expected.steps[0], expected.details[0], expected.results[0]]) {
      assert.ok(actual.includes(line), `section "${expected.heading}" must keep "${line}"`);
    }
  });

  // ---- A second report must not mutate the first one and retrieval is scoped.
  const mainSnapshot = JSON.stringify(service.getReport(mainId));
  service.addReport(otherId, {
    title: `${tag} other`,
    sections: [{
      heading: 'Omega Sample Preparation',
      outline: ['Prepare libraries for sequencing'],
      steps: ['Fragment cDNA'],
      details: ['Use 200 ng input material'],
      results: ['Libraries ready'],
    }],
  });
  assert.equal(JSON.stringify(service.getReport(mainId)), mainSnapshot, 'adding a report must not mutate an existing report');
  assert.equal(service.retrieve(otherId, 'phred').totalFragments, 0, 'retrieval must be scoped to the requested report');
  assert.equal(service.retrieve(mainId, 'fragment').totalFragments, 0, 'retrieval must not leak another report\'s sections');

  // ---- Layered granularity retrieval: headings -> outlines -> details.
  const layered = service.retrieve(mainId, 'deseq2');
  assert.ok(layered && Array.isArray(layered.layers), 'retrieve must return ordered layers');
  assert.deepEqual(
    layered.layers.map((layer) => layer.granularity),
    GRANULARITIES.slice(0, layered.layers.length),
    'layers must follow the headings -> outlines -> details order',
  );
  const flat = flattenLayers(layered);
  assert.equal(layered.totalFragments, flat.length, 'totalFragments must count the returned fragments');
  for (const record of flat) {
    const fragment = record.fragment;
    assert.ok(fragment && fragment.heading, 'every fragment must keep its section identity');
    assert.ok(typeof fragment.text === 'string' && fragment.text.length > 0, 'every fragment must keep its text');
  }
  assert.ok(
    flat.some((record) => record.granularity === 'outlines' && /deseq2/i.test(record.fragment.text)),
    'the outline mentioning DESeq2 must be retrievable at the outline granularity',
  );
  assert.ok(
    flat.every((record) => {
      const section = SELF_CHECK_SECTIONS.find((s) => s.heading === record.fragment.heading);
      if (!section) return false;
      const own = record.granularity === 'headings'
        ? [section.heading]
        : record.granularity === 'outlines'
          ? section.outline
          : [...section.details, ...section.steps];
      return own.some((line) => record.fragment.text.includes(line));
    }),
    'each fragment must carry its own granularity\'s text',
  );

  // A token present only in implementation details must not leak into the
  // heading/outline layers.
  const detailOnly = service.retrieve(mainId, 'phred');
  const detailFlat = flattenLayers(detailOnly);
  assert.ok(detailFlat.length >= 1, 'phred must be retrievable from the implementation-detail layer');
  assert.ok(detailFlat.every((record) => record.granularity === 'details'), 'details-only tokens must not leak into coarser layers');
  assert.ok(detailFlat.every((record) => /fastqc|phred/i.test(record.fragment.text)), 'detail fragments must carry the matching text');

  const everything = service.retrieve(mainId, '');
  const headingLayer = (everything.layers.find((layer) => layer.granularity === 'headings') || {}).fragments || [];
  assert.ok(headingLayer.length >= 1, 'an unconstrained query must at least return one heading fragment');
  assert.equal(service.retrieve(mainId, `${tag}-absent`).totalFragments, 0, 'a query matching nothing must return no fragments');

  // ---- Unknown or malformed input is rejected, not silently ignored.
  assert.throws(() => service.retrieve(`${tag}-missing`, 'x'), /unknown report/, 'retrieval from an unknown report must fail');
  assert.throws(() => service.addReport('', { sections: SELF_CHECK_SECTIONS }), /report id/, 'an empty report id must be rejected');
  assert.throws(() => service.addReport(`${tag}-bad`, { sections: [] }), /non-empty/, 'a report without sections must be rejected');
  assert.throws(() => service.addSummary('   '), /summary/, 'an empty summary must be rejected');

  // ---- Rolling summary context keeps a contiguous suffix ending at the newest.
  const summaries = [];
  for (let index = 0; index < 8; index += 1) {
    const text = `${tag}-summary-${index}: section ${index} summarised`;
    service.addSummary(text);
    summaries.push(text);
  }
  assert.equal(service.getSummaries().length, beforeSummaries + summaries.length, 'getSummaries must report every added summary');
  const rolling = service.rollingContext();
  assert.equal(typeof rolling, 'string', 'rollingContext must render a prompt-ready string');
  const present = summaries.map((text) => rolling.includes(text));
  assert.ok(present[present.length - 1], 'the newest summary must always stay in the rolling context');
  const firstKept = present.indexOf(true);
  assert.ok(firstKept !== -1, 'the rolling context must keep at least the newest summary');
  present.forEach((kept, index) => {
    if (index < firstKept) assert.ok(!kept, 'the rolling context may only drop the oldest summaries, not keep gaps');
    else assert.ok(kept, 'the rolling context must keep a contiguous suffix of recent summaries');
  });

  // ---- The next assembly reflects the new state immediately, exactly once.
  const latest = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(latest.sections) && Array.isArray(latest.contexts), 'assemble must return sections and contexts');
  assert.ok(prefixedNames(latest, 'sections').length >= 1, 'the Plugin must register a prefixed system section');
  assert.ok(prefixedNames(latest, 'contexts').length >= 1, 'the Plugin must register a prefixed dynamic context');
  const latestText = assembledText(latest);
  assert.ok(latestText.includes(mainId), 'the assembled prompt must expose the stored report id');
  assert.ok(latestText.includes(otherId), 'the assembled prompt must expose every stored report id');
  for (const heading of headings) {
    assert.ok(latestText.includes(heading), `the assembled prompt must list the heading "${heading}"`);
  }
  const newestSummary = summaries[summaries.length - 1];
  assert.equal(countIn(latestText, newestSummary), 1, 'the newest rolling summary must be injected exactly once');
  assert.notEqual(latestText, baseline, 'the assembled prompt must change after the memory state changes');
}
