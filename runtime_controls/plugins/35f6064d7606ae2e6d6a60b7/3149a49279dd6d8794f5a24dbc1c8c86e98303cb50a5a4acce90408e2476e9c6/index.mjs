// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'spark-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'sparkCtxMem';
const SECTION_NAME = PREFIX + '.context';
const SERVICE_NAME = PREFIX + '.service';
const DEFAULT_SIMILARITY_THRESHOLD = 8;
const DEFAULT_PATCH_SIDE_MM = 1.0;
const DEFAULT_TUMOR_AREA_MIN = 0.1;
const DEFAULT_MASK_DOWNSCALE = 16;
const PATCH_ID_RE = /^-?\d+:-?\d+$/;
const CELL_REQUIRED_FIELDS = [
  'index',
  'cell_class',
  'polygon',
  'CentroidPix',
  'in_mask_set',
  'ImageColor',
  'ImageGrey',
  'ImageMask',
];

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(label + ' must be a finite number');
  }
}

function assertPositive(v, label) {
  assertFiniteNumber(v, label);
  if (v <= 0) throw new RangeError(label + ' must be > 0');
}

function normalizeTitle(title) {
  if (typeof title !== 'string') throw new TypeError('title must be a string');
  return title.trim().toLowerCase().replace(/\s+/g, ' ');
}

function tokenSet(text) {
  const norm = normalizeTitle(text);
  if (norm.length === 0) return new Set();
  return new Set(norm.split(/[^a-z0-9]+/).filter((t) => t.length > 0));
}

// Jaccard similarity scaled to 0..10, mirroring SPARK's composite 0-10 score.
export function similarityScore(a, b) {
  const sa = tokenSet(a);
  const sb = tokenSet(b);
  if (sa.size === 0 && sb.size === 0) return 10;
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter += 1;
  const union = sa.size + sb.size - inter;
  return (inter / union) * 10;
}

export function isDuplicate(title, existingTitles, threshold = DEFAULT_SIMILARITY_THRESHOLD) {
  assertFiniteNumber(threshold, 'threshold');
  if (!Array.isArray(existingTitles)) throw new TypeError('existingTitles must be an array');
  const norm = normalizeTitle(title);
  for (const t of existingTitles) {
    if (normalizeTitle(t) === norm) return true;
    if (similarityScore(title, t) > threshold) return true;
  }
  return false;
}

export function createIdeaStore(options = {}) {
  const threshold = options.similarityThreshold ?? DEFAULT_SIMILARITY_THRESHOLD;
  assertFiniteNumber(threshold, 'similarityThreshold');
  const raw = [];
  const refined = [];
  const seen = new Set();

  function stageList(stage) {
    return stage === 'refined' ? refined : raw;
  }

  function addIdea(idea, stage = 'raw') {
    if (!idea || typeof idea !== 'object') throw new TypeError('idea must be an object');
    if (typeof idea.title !== 'string' || idea.title.trim().length === 0) {
      throw new TypeError('idea.title must be a non-empty string');
    }
    if (stage !== 'raw' && stage !== 'refined') {
      throw new TypeError('stage must be "raw" or "refined"');
    }
    const titles = raw.map((i) => i.title);
    if (isDuplicate(idea.title, titles, threshold)) {
      return { added: false, reason: 'duplicate' };
    }
    const uid = createHash('sha256')
      .update(normalizeTitle(idea.title))
      .digest('hex')
      .slice(0, 12);
    if (seen.has(uid)) return { added: false, reason: 'duplicate' };
    seen.add(uid);
    const record = { uid, title: idea.title, stage, payload: idea };
    stageList(stage).push(record);
    return { added: true, uid };
  }

  function titles(stage = 'raw') {
    return stageList(stage).map((r) => r.title);
  }

  function snapshot() {
    return {
      similarityThreshold: threshold,
      raw: raw.map((r) => ({ uid: r.uid, title: r.title, payload: r.payload })),
      refined: refined.map((r) => ({ uid: r.uid, title: r.title, payload: r.payload })),
    };
  }

  function restore(snap) {
    if (!snap || typeof snap !== 'object') throw new TypeError('snapshot must be an object');
    if (snap.raw !== undefined && !Array.isArray(snap.raw)) {
      throw new TypeError('snapshot.raw must be an array');
    }
    if (snap.refined !== undefined && !Array.isArray(snap.refined)) {
      throw new TypeError('snapshot.refined must be an array');
    }
    raw.length = 0;
    refined.length = 0;
    seen.clear();
    for (const r of snap.raw ?? []) addIdea(r.payload ?? { title: r.title }, 'raw');
    for (const r of snap.refined ?? []) addIdea(r.payload ?? { title: r.title }, 'refined');
    return { raw: raw.length, refined: refined.length };
  }

  return { addIdea, titles, snapshot, restore, size: () => raw.length + refined.length };
}

export function validateCellObject(cell) {
  if (!cell || typeof cell !== 'object') throw new TypeError('cell must be an object');
  const missing = CELL_REQUIRED_FIELDS.filter((f) => !(f in cell));
  if (missing.length > 0) {
    return { valid: false, missing };
  }
  if (!Array.isArray(cell.polygon) || cell.polygon.length < 3) {
    return { valid: false, missing: [], reason: 'polygon must have >= 3 points' };
  }
  if (!Array.isArray(cell.CentroidPix) || cell.CentroidPix.length !== 2) {
    return { valid: false, missing: [], reason: 'CentroidPix must be [x,y]' };
  }
  return { valid: true, missing: [] };
}

export function polygonBBox(polygon) {
  if (!Array.isArray(polygon) || polygon.length === 0) {
    throw new TypeError('polygon must be a non-empty array');
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of polygon) {
    if (!Array.isArray(p) || p.length !== 2) throw new TypeError('polygon point must be [x,y]');
    const [x, y] = p;
    assertFiniteNumber(x, 'polygon x');
    assertFiniteNumber(y, 'polygon y');
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}

// Deterministic spatial index: bucket cells by patch id using centroid mapping.
export function assignCellsToPatches(cells, options = {}) {
  if (!Array.isArray(cells)) throw new TypeError('cells must be an array');
  const patchSidePx = options.patchSidePx ?? 1000;
  assertPositive(patchSidePx, 'patchSidePx');
  const originX = options.originX ?? 0;
  const originY = options.originY ?? 0;
  assertFiniteNumber(originX, 'originX');
  assertFiniteNumber(originY, 'originY');
  const buckets = new Map();
  for (const cell of cells) {
    const check = validateCellObject(cell);
    if (!check.valid) continue;
    const [cx, cy] = cell.CentroidPix;
    const px = Math.floor((cx - originX) / patchSidePx);
    const py = Math.floor((cy - originY) / patchSidePx);
    const key = px + ':' + py;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(cell.index);
  }
  return buckets;
}

// Convert a global pixel point into a patch-local, downscaled coordinate.
export function downscalePointIntoLocalArea(point, patchId, options = {}) {
  if (!Array.isArray(point) || point.length !== 2) {
    throw new TypeError('point must be [x,y]');
  }
  assertFiniteNumber(point[0], 'point x');
  assertFiniteNumber(point[1], 'point y');
  if (typeof patchId !== 'string' || !PATCH_ID_RE.test(patchId)) {
    throw new TypeError('patchId must be "px:py"');
  }
  const patchSidePx = options.patchSidePx ?? 1000;
  const downscale = options.downscale ?? DEFAULT_MASK_DOWNSCALE;
  assertPositive(patchSidePx, 'patchSidePx');
  assertPositive(downscale, 'downscale');
  const [px, py] = patchId.split(':').map(Number);
  const localX = point[0] - px * patchSidePx;
  const localY = point[1] - py * patchSidePx;
  return [localX / downscale, localY / downscale];
}

function assertPatch(patch) {
  if (!patch || typeof patch !== 'object') throw new TypeError('patch must be an object');
  const frac = patch.tumorAreaFraction;
  assertFiniteNumber(frac, 'tumorAreaFraction');
  if (frac < 0 || frac > 1) {
    throw new RangeError('tumorAreaFraction must be within [0,1]');
  }
  return frac;
}

// Keep only patches whose tumor area fraction meets the threshold.
export function filterSignificantPatches(patches, options = {}) {
  if (!Array.isArray(patches)) throw new TypeError('patches must be an array');
  const minTumorArea = options.minTumorArea ?? DEFAULT_TUMOR_AREA_MIN;
  assertFiniteNumber(minTumorArea, 'minTumorArea');
  if (minTumorArea < 0 || minTumorArea > 1) {
    throw new RangeError('minTumorArea must be within [0,1]');
  }
  const kept = [];
  for (const p of patches) {
    if (assertPatch(p) >= minTumorArea) kept.push(p);
  }
  return kept;
}

// Validate one source and derive the patch statistics the plugin owns itself.
function normalizeSource(source) {
  if (!source || typeof source !== 'object') throw new TypeError('source must be an object');
  if (typeof source.id !== 'string' || source.id.length === 0) {
    throw new TypeError('source.id must be a non-empty string');
  }
  const fields = Array.isArray(source.fields) ? source.fields.slice() : [];
  let patches = [];
  if (source.patches !== undefined) {
    if (!Array.isArray(source.patches)) throw new TypeError('source.patches must be an array');
    patches = source.patches.map((patch) => {
      if (!patch || typeof patch !== 'object') throw new TypeError('patch must be an object');
      const frac = assertPatch(patch);
      if (typeof patch.id !== 'string' || !PATCH_ID_RE.test(patch.id)) {
        throw new TypeError('patch.id must be "px:py"');
      }
      return { id: patch.id, tumorAreaFraction: frac };
    });
  }
  return { id: source.id, kind: source.kind ?? 'unknown', fields, patches };
}

function summarizeSource(normalized, minTumorArea) {
  const missing = CELL_REQUIRED_FIELDS.filter((f) => !normalized.fields.includes(f));
  const significant = filterSignificantPatches(normalized.patches, { minTumorArea });
  return {
    id: normalized.id,
    kind: normalized.kind,
    fields: normalized.fields.slice(),
    missingFields: missing,
    patchCount: normalized.patches.length,
    significantPatchCount: significant.length,
  };
}

export function buildContextManifest(sources, options = {}) {
  if (!Array.isArray(sources)) throw new TypeError('sources must be an array');
  const patchSideMm = options.patchSideMm ?? DEFAULT_PATCH_SIDE_MM;
  const minTumorArea = options.minTumorArea ?? DEFAULT_TUMOR_AREA_MIN;
  const maskDownscale = options.maskDownscale ?? DEFAULT_MASK_DOWNSCALE;
  assertPositive(patchSideMm, 'patchSideMm');
  assertFiniteNumber(minTumorArea, 'minTumorArea');
  if (minTumorArea < 0 || minTumorArea > 1) {
    throw new RangeError('minTumorArea must be within [0,1]');
  }
  assertPositive(maskDownscale, 'maskDownscale');
  const entries = sources.map((source) => summarizeSource(normalizeSource(source), minTumorArea));
  return {
    patchSideMm,
    minTumorArea,
    maskDownscale,
    sources: entries,
    totalSources: entries.length,
    incompleteSources: entries.filter((e) => e.missingFields.length > 0).length,
  };
}

export function renderContextText(manifest, memory) {
  const lines = [];
  lines.push('Precomputed context manifest (SPARK-style, deterministic):');
  lines.push(
    '- patch side: ' +
      manifest.patchSideMm +
      ' mm; tumor area threshold: ' +
      manifest.minTumorArea +
      '; mask downscale: ' +
      manifest.maskDownscale,
  );
  for (const s of manifest.sources) {
    lines.push(
      '- source ' +
        s.id +
        ' (' +
        s.kind +
        '): patches=' +
        s.patchCount +
        ', significant=' +
        s.significantPatchCount +
        (s.missingFields.length > 0 ? ', missing fields=' + s.missingFields.join(',') : ''),
    );
  }
  lines.push('Idea memory (external database, agent built-in memory disabled):');
  lines.push('- raw ideas: ' + memory.rawCount + '; refined ideas: ' + memory.refinedCount);
  if (memory.recentTitles.length > 0) {
    lines.push('- existing titles (avoid duplicates): ' + memory.recentTitles.join(' | '));
  }
  return lines.join('\n');
}

function tail(list, maximum) {
  if (maximum === 0) return [];
  return list.slice(Math.max(0, list.length - maximum));
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }
  const patchSideMm = config.patchSideMm ?? DEFAULT_PATCH_SIDE_MM;
  const minTumorArea = config.minTumorArea ?? DEFAULT_TUMOR_AREA_MIN;
  const maskDownscale = config.maskDownscale ?? DEFAULT_MASK_DOWNSCALE;
  const similarityThreshold = config.similarityThreshold ?? DEFAULT_SIMILARITY_THRESHOLD;
  const maxTitles = config.maxTitles ?? 20;
  assertPositive(patchSideMm, 'patchSideMm');
  assertFiniteNumber(minTumorArea, 'minTumorArea');
  if (minTumorArea < 0 || minTumorArea > 1) {
    throw new RangeError('minTumorArea must be within [0,1]');
  }
  assertPositive(maskDownscale, 'maskDownscale');
  assertFiniteNumber(similarityThreshold, 'similarityThreshold');
  if (!Number.isInteger(maxTitles) || maxTitles < 0) {
    throw new RangeError('maxTitles must be a non-negative integer');
  }

  const store = createIdeaStore({ similarityThreshold });
  const state = {
    sources: [],
    memoryPolicy: 'disabled',
  };
  const manifestOptions = { patchSideMm, minTumorArea, maskDownscale };

  function registerSource(source) {
    const normalized = normalizeSource(source);
    // Validate patch fractions immediately so bad data is rejected at registration.
    summarizeSource(normalized, minTumorArea);
    const idx = state.sources.findIndex((s) => s.id === normalized.id);
    if (idx >= 0) state.sources[idx] = normalized;
    else state.sources.push(normalized);
    return normalized.id;
  }

  function addIdea(idea, stage = 'raw') {
    return store.addIdea(idea, stage);
  }

  function buildManifest() {
    return buildContextManifest(state.sources, manifestOptions);
  }

  function buildText() {
    const manifest = buildManifest();
    const rawTitles = store.titles('raw');
    const refinedTitles = store.titles('refined');
    return renderContextText(manifest, {
      rawCount: rawTitles.length,
      refinedCount: refinedTitles.length,
      recentTitles: [...tail(rawTitles, maxTitles), ...tail(refinedTitles, maxTitles)],
    });
  }

  // Exactly one prompt contribution: the prefixed section is the only node that
  // carries the manifest, so a single request never sees it twice.
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 40,
    text: () => buildText(),
  });

  const service = {
    registerSource,
    addIdea,
    titles: (stage) => store.titles(stage),
    snapshot: () => store.snapshot(),
    restore: (snap) => store.restore(snap),
    memoryPolicy: () => state.memoryPolicy,
    manifest: () => buildManifest(),
    render: () => buildText(),
    downscalePointIntoLocalArea: (point, patchId, options = {}) =>
      downscalePointIntoLocalArea(point, patchId, {
        patchSidePx: options.patchSidePx ?? 1000,
        downscale: options.downscale ?? maskDownscale,
      }),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, service);
  }

  return service;
}