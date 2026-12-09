// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  similarityScore,
  isDuplicate,
  createIdeaStore,
  validateCellObject,
  polygonBBox,
  assignCellsToPatches,
  downscalePointIntoLocalArea,
  filterSignificantPatches,
  buildContextManifest,
  renderContextText,
  apply,
} from './index.mjs';

const CELL_FIELDS = [
  'index',
  'cell_class',
  'polygon',
  'CentroidPix',
  'in_mask_set',
  'ImageColor',
  'ImageGrey',
  'ImageMask',
];

const PATCHES = [
  { id: '1:0', tumorAreaFraction: 0.05 },
  { id: '2:0', tumorAreaFraction: 0.1 },
  { id: '3:0', tumorAreaFraction: 0.12 },
  { id: '4:0', tumorAreaFraction: 0.5 },
];

function cell(index, centroid = [0, 0]) {
  return {
    index,
    cell_class: 'Tumor',
    polygon: [[0, 0], [1, 0], [0, 1]],
    CentroidPix: centroid,
    in_mask_set: true,
    ImageColor: [1, 2, 3],
    ImageGrey: 10,
    ImageMask: 1,
  };
}

function fakeCtx() {
  const sections = [];
  const contexts = [];
  const services = new Map();
  return {
    sections,
    contexts,
    services,
    systemPrompt: {
      section(node) {
        if (sections.some((s) => s.name === node.name)) {
          throw new Error('duplicate section ' + node.name);
        }
        sections.push(node);
        return () => {};
      },
      context(node) {
        contexts.push(node);
        return () => {};
      },
      async assemble() {
        const view = (n) => ({ name: n.name, text: typeof n.text === 'function' ? n.text({}) : n.text });
        return { sections: sections.map(view), contexts: contexts.map(view) };
      },
    },
    provide(serviceName, value) {
      services.set(serviceName, value);
      return () => {};
    },
    reflect: {
      get(serviceName) {
        return services.get(serviceName);
      },
    },
  };
}

test('exported plugin identity stays prefixed and injects systemPrompt', () => {
  assert.equal(name, 'spark-context-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('similarityScore is 0..10 and identity scores 10', () => {
  assert.equal(similarityScore('fibroblast nuclear perimeter', 'fibroblast nuclear perimeter'), 10);
  assert.equal(similarityScore('fibroblast nuclear perimeter', 'plasma cell density'), 0);
  assert.throws(() => similarityScore(3, 'x'), TypeError);
});

test('isDuplicate catches exact casing/whitespace and near duplicates', () => {
  const existing = ['Fibroblast nuclear perimeter heterogeneity in zone 3'];
  assert.equal(isDuplicate('  fibroblast NUCLEAR perimeter heterogeneity in zone 3 ', existing), true);
  assert.equal(
    isDuplicate('Fibroblast nuclear perimeter heterogeneity in zone 7', existing, 5),
    true,
  );
  assert.equal(isDuplicate('Neutrophil shape factor at invasive border', existing), false);
  assert.throws(() => isDuplicate('x', 'not-an-array'), TypeError);
});

test('createIdeaStore dedupes and supports snapshot/restore', () => {
  const store = createIdeaStore({ similarityThreshold: 8 });
  const first = store.addIdea({ title: 'Alpha beta gamma', note: 'n1' });
  assert.equal(first.added, true);
  assert.deepEqual(store.addIdea({ title: ' ALPHA  beta gamma ' }), {
    added: false,
    reason: 'duplicate',
  });
  assert.equal(store.addIdea({ title: 'Plasma cell density near tumor front' }, 'refined').added, true);
  assert.deepEqual(store.titles('raw'), ['Alpha beta gamma']);
  assert.deepEqual(store.titles('refined'), ['Plasma cell density near tumor front']);

  const snap = JSON.parse(JSON.stringify(store.snapshot()));
  assert.equal(store.restore(snap).raw, 1);
  assert.equal(store.restore(snap).refined, 1);
  assert.deepEqual(store.titles('raw'), ['Alpha beta gamma']);
  assert.throws(() => store.addIdea({}), TypeError);
  assert.throws(() => store.restore(null), TypeError);
});

test('validateCellObject reports missing schema fields', () => {
  assert.deepEqual(validateCellObject(cell(1)), { valid: true, missing: [] });
  const partial = validateCellObject({ index: 1, cell_class: 'Tumor' });
  assert.equal(partial.valid, false);
  assert.ok(partial.missing.includes('polygon'));
  assert.ok(partial.missing.includes('CentroidPix'));
  assert.throws(() => validateCellObject(null), TypeError);
});

test('polygonBBox bounds a polygon and rejects malformed points', () => {
  assert.deepEqual(polygonBBox([[1, 2], [5, 2], [3, 9]]), {
    minX: 1,
    minY: 2,
    maxX: 5,
    maxY: 9,
  });
  assert.throws(() => polygonBBox([[1], [2, 3]]), TypeError);
});

test('assignCellsToPatches buckets by centroid at the patch side', () => {
  const buckets = assignCellsToPatches([cell(1, [10, 10]), cell(2, [1500, 900])], {
    patchSidePx: 1000,
  });
  assert.deepEqual(buckets.get('0:0'), [1]);
  assert.deepEqual(buckets.get('1:0'), [2]);
});

test('downscalePointIntoLocalArea maps global pixels into patch-local downscaled space', () => {
  assert.deepEqual(
    downscalePointIntoLocalArea([1500, 2500], '2:1', { patchSidePx: 1000, downscale: 16 }),
    [(1500 - 2000) / 16, (2500 - 1000) / 16],
  );
  assert.throws(
    () => downscalePointIntoLocalArea([1, 2], 'not-a-patch', { patchSidePx: 1000, downscale: 16 }),
    TypeError,
  );
});

test('filterSignificantPatches keeps only patches at/above the tumor fraction threshold', () => {
  const kept = filterSignificantPatches(PATCHES, { minTumorArea: 0.1 });
  assert.deepEqual(kept.map((p) => p.id), ['2:0', '3:0', '4:0']);
  assert.throws(
    () => filterSignificantPatches([{ id: '9:9', tumorAreaFraction: 1.4 }]),
    RangeError,
  );
  assert.throws(() => filterSignificantPatches('nope'), TypeError);
});

test('buildContextManifest derives patch statistics from patches, not caller claims', () => {
  const manifest = buildContextManifest(
    [
      {
        id: 'wsi-1',
        kind: 'wsi',
        fields: CELL_FIELDS,
        patches: PATCHES,
        patchCount: 99,
        significantPatchCount: 99,
      },
      { id: 'mask-1', kind: 'segmentation_mask', fields: ['index', 'cell_class'] },
    ],
    { minTumorArea: 0.1, maskDownscale: 16 },
  );
  const wsi = manifest.sources[0];
  assert.equal(wsi.patchCount, 4);
  assert.equal(wsi.significantPatchCount, 3);
  assert.deepEqual(wsi.missingFields, []);
  const mask = manifest.sources[1];
  assert.ok(mask.missingFields.includes('polygon'));
  assert.ok(mask.missingFields.includes('CentroidPix'));
  assert.equal(manifest.incompleteSources, 1);
  assert.equal(manifest.maskDownscale, 16);
});

test('buildContextManifest rejects sources without ids and out-of-range patch fractions', () => {
  assert.throws(() => buildContextManifest([{}]), TypeError);
  assert.throws(
    () =>
      buildContextManifest([
        { id: 'wsi-1', fields: CELL_FIELDS, patches: [{ id: '9:9', tumorAreaFraction: 1.4 }] },
      ]),
    RangeError,
  );
});

test('renderContextText carries one manifest marker, counts, titles and missing fields', () => {
  const manifest = buildContextManifest(
    [
      { id: 'wsi-1', kind: 'wsi', fields: CELL_FIELDS, patches: PATCHES },
      { id: 'mask-1', kind: 'segmentation_mask', fields: ['index'] },
    ],
    { minTumorArea: 0.1, maskDownscale: 16 },
  );
  const text = renderContextText(manifest, {
    rawCount: 2,
    refinedCount: 1,
    recentTitles: ['A', 'B', 'C'],
  });
  assert.equal(text.split('Precomputed context manifest').length - 1, 1);
  assert.ok(text.includes('Idea memory'));
  assert.ok(text.includes('raw ideas: 2; refined ideas: 1'));
  assert.ok(text.includes('patches=4, significant=3'));
  assert.ok(text.includes('missing fields='));
  assert.ok(text.includes('A | B | C'));
  assert.match(text, /built-in memory[^\n]*disabled/i);
  assert.ok(text.includes('16'));
});

test('apply injects the manifest once and publishes a live service', async () => {
  const ctx = fakeCtx();
  const service = apply(ctx, { maxTitles: 5 });
  assert.equal(ctx.sections.length, 1);
  assert.equal(ctx.sections[0].name, 'sparkCtxMem.context');
  assert.equal(ctx.contexts.length, 0);
  assert.equal(ctx.reflect.get('sparkCtxMem.service'), service);
  assert.equal(service.memoryPolicy(), 'disabled');
  assert.equal(service.manifest().totalSources, 0);

  service.registerSource({
    id: 'wsi-1',
    kind: 'wsi',
    fields: CELL_FIELDS,
    patches: PATCHES,
    patchCount: 999,
    significantPatchCount: 999,
  });
  service.registerSource({ id: 'mask-1', kind: 'segmentation_mask', fields: ['index'] });

  let assembled = await ctx.systemPrompt.assemble({});
  let text = assembled.sections.map((s) => s.text).join('\n');
  assert.equal(text.split('Precomputed context manifest').length - 1, 1);
  assert.ok(text.includes('source wsi-1 (wsi): patches=4, significant=3'));
  assert.ok(text.includes('source mask-1 (segmentation_mask)'));
  assert.ok(text.includes('raw ideas: 0; refined ideas: 0'));

  const added = service.addIdea({ title: 'Alpha beta gamma' });
  assert.equal(added.added, true);
  assembled = await ctx.systemPrompt.assemble({});
  text = assembled.sections.map((s) => s.text).join('\n');
  assert.ok(text.includes('raw ideas: 1'));
  assert.ok(text.includes('Alpha beta gamma'));
  assert.ok(text.includes('patches=4, significant=3'));

  const duplicate = service.addIdea({ title: '  ALPHA beta GAMMA ' });
  assert.deepEqual(duplicate, { added: false, reason: 'duplicate' });

  assert.deepEqual(
    service.downscalePointIntoLocalArea([1500, 2500], '2:1', { patchSidePx: 1000, downscale: 16 }),
    [-31.25, 93.75],
  );
});

test('apply rejects unusable hosts and invalid configuration', () => {
  assert.throws(() => apply(null), TypeError);
  assert.throws(() => apply({}), TypeError);
  assert.throws(() => apply(fakeCtx(), { maxTitles: -1 }), RangeError);
  assert.throws(() => apply(fakeCtx(), { minTumorArea: 2 }), RangeError);
});

// Runtime half of the native contract. The host boots the real plugin, then
// calls this with the real ctx; never apply the plugin a second time here.
export async function runtimeCheck(ctx, assert, meta = {}) {
  if (meta && meta.role !== undefined) assert.equal(meta.role, 'contextMemory');
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function');

  const service = ctx.reflect.get('sparkCtxMem.service');
  assert.ok(service, 'installed plugin must provide sparkCtxMem.service');
  for (const method of [
    'registerSource',
    'addIdea',
    'titles',
    'snapshot',
    'restore',
    'memoryPolicy',
    'manifest',
    'render',
    'downscalePointIntoLocalArea',
  ]) {
    assert.equal(typeof service[method], 'function', 'service.' + method + ' must be a function');
  }

  const marker = 'Precomputed context manifest';
  const countMarker = (text) => text.split(marker).length - 1;
  const readPrompt = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    const manifestSections = (assembled.sections ?? []).filter((s) =>
      String(s.text ?? '').includes(marker),
    );
    assert.equal(manifestSections.length, 1, 'exactly one prompt node carries the manifest');
    assert.ok(
      String(manifestSections[0].name).startsWith('sparkCtxMem'),
      'manifest node must use the plugin prefix',
    );
    const nodes = [...(assembled.sections ?? []), ...(assembled.contexts ?? [])];
    return {
      text: nodes.map((n) => String(n.text ?? '')).join('\n'),
      manifestSections,
    };
  };

  let prompt = await readPrompt();
  assert.equal(countMarker(prompt.text), 1);
  assert.equal(service.memoryPolicy(), 'disabled');
  assert.match(prompt.text, /built-in memory[^\n]*disabled/i);
  assert.ok(prompt.text.includes(String(service.manifest().maskDownscale)));

  const sourcesBefore = service.manifest().sources.length;
  const wsiId = 'native-runtime-wsi';
  const maskId = 'native-runtime-seg-mask';
  await service.registerSource({
    id: wsiId,
    kind: 'wsi',
    fields: CELL_FIELDS.slice(),
    patches: PATCHES.map((p) => ({ ...p })),
  });
  await service.registerSource({
    id: maskId,
    kind: 'segmentation_mask',
    fields: ['index', 'cell_class'],
  });

  const manifest = service.manifest();
  assert.equal(manifest.sources.length, sourcesBefore + 2);
  const wsi = manifest.sources.find((s) => s.id === wsiId);
  assert.ok(wsi, 'registered WSI source must appear in the manifest');
  assert.equal(wsi.patchCount, 4);
  assert.equal(wsi.significantPatchCount, 3);
  assert.deepEqual(wsi.missingFields, []);
  const mask = manifest.sources.find((s) => s.id === maskId);
  assert.ok(mask.missingFields.includes('polygon'));
  assert.ok(mask.missingFields.includes('CentroidPix'));
  assert.equal(manifest.incompleteSources, 1);

  const rawBefore = service.titles('raw').length;
  const title = 'Native runtime fibroblast nuclear perimeter heterogeneity';
  assert.equal(service.addIdea({ title }).added, true);
  assert.equal(service.titles('raw').length, rawBefore + 1);
  assert.deepEqual(service.addIdea({ title: title.toUpperCase() }), {
    added: false,
    reason: 'duplicate',
  });

  const snapshot = JSON.parse(JSON.stringify(service.snapshot()));
  assert.equal(service.restore(snapshot).raw, service.titles('raw').length);
  assert.equal(service.restore(snapshot).refined, service.titles('refined').length);

  assert.deepEqual(
    service.downscalePointIntoLocalArea([1500, 2500], '2:1', { patchSidePx: 1000, downscale: 16 }),
    [-31.25, 93.75],
  );
  assert.throws(
    () => service.downscalePointIntoLocalArea([1, 2], 'not-a-patch', { patchSidePx: 1000, downscale: 16 }),
    TypeError,
  );
  assert.throws(() => service.registerSource({}), TypeError);
  assert.throws(
    () =>
      service.registerSource({
        id: 'native-runtime-bad-patch',
        fields: CELL_FIELDS.slice(),
        patches: [{ id: '9:9', tumorAreaFraction: 1.4 }],
      }),
    RangeError,
  );

  prompt = await readPrompt();
  assert.equal(countMarker(prompt.text), 1);
  assert.ok(prompt.text.includes('source ' + wsiId));
  assert.ok(prompt.text.includes('source ' + maskId));
  assert.ok(prompt.text.includes('patches=4, significant=3'));
  assert.ok(prompt.text.includes('Idea memory'));
  assert.ok(prompt.text.includes('raw ideas: ' + service.titles('raw').length));
  assert.ok(prompt.text.includes(title));
  assert.ok(prompt.text.includes('missing fields='));

  const repeated = await readPrompt();
  assert.equal(repeated.text, prompt.text, 'repeated assembly with unchanged state must be stable');
}