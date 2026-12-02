// LOCKED: false
// LOCKED: false
export const name = 'care-evidence-context';
export const inject = ['systemPrompt'];

export const DEFAULT_CONFIDENCE_THRESHOLD = 0.7;
export const VIEW_TYPES = Object.freeze(['zoom_in', 'mask', 'global']);
export const SECTION_NAME = 'care-evidence-context:evidence';
export const SERVICE_NAME = 'careEvidenceContext';

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function assertPlainObject(v, label) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

/**
 * Binary entropy of a probability map, in nats, using natural log.
 * H = -(p ln p + (1-p) ln(1-p)), with 0 ln 0 := 0.
 * Returns 0 for degenerate maps (all 0 or all 1).
 */
export function binaryEntropy(probabilities) {
  if (!Array.isArray(probabilities) && !ArrayBuffer.isView(probabilities)) {
    throw new TypeError('probabilities must be an array or typed array');
  }
  const n = probabilities.length;
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const p = probabilities[i];
    if (!isFiniteNumber(p) || p < 0 || p > 1) {
      throw new RangeError(`probability at index ${i} must be a finite number in [0,1]`);
    }
    if (p > 0 && p < 1) {
      sum += -(p * Math.log(p) + (1 - p) * Math.log(1 - p));
    }
  }
  return sum / n;
}

/**
 * Confidence C = 1 - H(Mp)/log(2), clamped to [0,1].
 * A uniform 0.5 map yields 0; a fully saturated map yields 1.
 */
export function maskConfidence(probabilities) {
  const h = binaryEntropy(probabilities);
  const c = 1 - h / Math.log(2);
  if (c < 0) return 0;
  if (c > 1) return 1;
  return c;
}

function normalizeThreshold(threshold) {
  if (threshold === undefined || threshold === null) return DEFAULT_CONFIDENCE_THRESHOLD;
  if (!isFiniteNumber(threshold) || threshold < 0 || threshold > 1) {
    throw new RangeError('confidenceThreshold must be a finite number in [0,1]');
  }
  return threshold;
}

function normalizeViewType(viewType) {
  if (viewType === undefined || viewType === null) return 'global';
  if (typeof viewType !== 'string' || !VIEW_TYPES.includes(viewType)) {
    throw new RangeError(`viewType must be one of ${VIEW_TYPES.join(', ')}`);
  }
  return viewType;
}

function normalizeMaskEntry(entry, index) {
  assertPlainObject(entry, `mask[${index}]`);
  const { name: entityName, probabilities } = entry;
  if (typeof entityName !== 'string' || entityName.trim() === '') {
    throw new TypeError(`mask[${index}].name must be a non-empty string`);
  }
  if (!Array.isArray(probabilities) && !ArrayBuffer.isView(probabilities)) {
    throw new TypeError(`mask[${index}].probabilities must be an array or typed array`);
  }
  if (probabilities.length === 0) {
    throw new RangeError(`mask[${index}].probabilities must not be empty`);
  }
  return { name: entityName.trim(), probabilities };
}

/**
 * Compute a bounding box (inclusive min, exclusive max) over pixels whose
 * probability is >= 0.5. Returns null when no pixel crosses the threshold.
 */
export function maskBoundingBox(probabilities, width, height) {
  if (!Number.isInteger(width) || width <= 0) throw new RangeError('width must be a positive integer');
  if (!Number.isInteger(height) || height <= 0) throw new RangeError('height must be a positive integer');
  if (probabilities.length !== width * height) {
    throw new RangeError('probabilities length must equal width*height');
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = probabilities[y * width + x];
      if (!isFiniteNumber(p) || p < 0 || p > 1) {
        throw new RangeError(`probability at (${x},${y}) must be a finite number in [0,1]`);
      }
      if (p >= 0.5) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (minX === Infinity) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

/**
 * Render a binary mask as a compact run-length string over 0/1 values.
 * Deterministic and dependency-free; used as the mask view descriptor payload.
 */
export function renderBinaryMask(probabilities, threshold = 0.5) {
  if (!isFiniteNumber(threshold) || threshold < 0 || threshold > 1) {
    throw new RangeError('threshold must be a finite number in [0,1]');
  }
  const bits = [];
  for (let i = 0; i < probabilities.length; i += 1) {
    const p = probabilities[i];
    if (!isFiniteNumber(p) || p < 0 || p > 1) {
      throw new RangeError(`probability at index ${i} must be a finite number in [0,1]`);
    }
    bits.push(p >= threshold ? '1' : '0');
  }
  return bits.join('');
}

/**
 * Build the evidence context for a single VQA request.
 *
 * @param {object} request
 * @param {Array<{name:string, probabilities:ArrayLike<number>}>} request.masks
 * @param {string} [request.viewType] one of zoom_in | mask | global
 * @param {number} [request.confidenceThreshold] default 0.7
 * @param {number} [request.width] required for zoom_in bounding box
 * @param {number} [request.height] required for zoom_in bounding box
 * @returns {{viewType:string, kept:Array, dropped:Array, imageDescriptors:Array<string>, metadataLines:Array<string>, promptText:string, fallback:boolean}}
 */
export function buildEvidenceContext(request) {
  assertPlainObject(request, 'request');
  const masks = request.masks === undefined ? [] : request.masks;
  if (!Array.isArray(masks)) throw new TypeError('request.masks must be an array');
  const viewType = normalizeViewType(request.viewType);
  const threshold = normalizeThreshold(request.confidenceThreshold);

  const kept = [];
  const dropped = [];
  for (let i = 0; i < masks.length; i += 1) {
    const entry = normalizeMaskEntry(masks[i], i);
    const confidence = maskConfidence(entry.probabilities);
    const record = { name: entry.name, confidence, probabilities: entry.probabilities };
    if (confidence < threshold) {
      dropped.push({ name: record.name, confidence });
    } else {
      kept.push(record);
    }
  }

  const fallback = kept.length === 0;
  const effectiveView = fallback ? 'global' : viewType;
  const imageDescriptors = [];
  const metadataLines = [];

  if (fallback) {
    imageDescriptors.push('global:all-ones');
  } else if (effectiveView === 'global') {
    imageDescriptors.push('global:all-ones');
    for (const record of kept) {
      metadataLines.push(
        `<image> (instance: ${record.name}, confidence: ${(record.confidence * 100).toFixed(2)}%)`,
      );
    }
  } else if (effectiveView === 'mask') {
    for (const record of kept) {
      imageDescriptors.push(`mask:${record.name}:${renderBinaryMask(record.probabilities)}`);
      metadataLines.push(
        `<image> (instance: ${record.name}, confidence: ${(record.confidence * 100).toFixed(2)}%)`,
      );
    }
  } else {
    const width = request.width;
    const height = request.height;
    if (!Number.isInteger(width) || !Number.isInteger(height)) {
      throw new RangeError('zoom_in view requires integer width and height');
    }
    for (const record of kept) {
      const box = maskBoundingBox(record.probabilities, width, height);
      if (box === null) {
        imageDescriptors.push(`zoom_in:${record.name}:empty`);
      } else {
        imageDescriptors.push(
          `zoom_in:${record.name}:x=${box.x},y=${box.y},w=${box.width},h=${box.height}`,
        );
      }
      metadataLines.push(
        `<image> (instance: ${record.name}, confidence: ${(record.confidence * 100).toFixed(2)}%)`,
      );
    }
  }

  const header = [
    'Region clues are hints proposed by another assistant.',
    'Trust a clue when it agrees with the image and its confidence is high; otherwise disregard it.',
    `Selected clue type: ${effectiveView}.`,
  ];
  if (fallback) {
    header.push('No mask passed the confidence threshold; falling back to ROI-free global context.');
  }
  const promptText = [...header, ...metadataLines].join('\n');

  return {
    viewType: effectiveView,
    kept: kept.map((r) => ({ name: r.name, confidence: r.confidence })),
    dropped,
    imageDescriptors,
    metadataLines,
    promptText,
    fallback,
  };
}

/**
 * Plugin state holder. Kept module-local so apply() can be called once per ctx.
 */
function createState() {
  return {
    lastContext: null,
    requestCount: 0,
  };
}

/**
 * Services installed by apply(), keyed by the ctx they were applied to.
 * Profile startup may run the plugin's apply() again for the same ctx (for
 * example after a hot reload or a replayed installation step). Registering the
 * same prompt section twice is a hard error, so a repeat apply must reuse the
 * section and service that the first apply installed instead of rebuilding
 * them.
 */
const installedByCtx = new WeakMap();

/**
 * Return the care-evidence-context service that is actually installed on this
 * ctx, or undefined when the plugin has not been applied here. Reads the
 * profile service registry first (ctx.reflect.get), so the caller observes the
 * same instance the model turns see.
 */
export function installedService(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  if (ctx.reflect && typeof ctx.reflect.get === 'function') {
    const provided = ctx.reflect.get(SERVICE_NAME);
    if (provided !== undefined) return provided;
  }
  if (typeof ctx.get === 'function') {
    const provided = ctx.get(SERVICE_NAME);
    if (provided !== undefined) return provided;
  }
  return installedByCtx.get(ctx);
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }
  assertPlainObject(config, 'config');
  const defaultThreshold = normalizeThreshold(config.confidenceThreshold);

  const existing = installedByCtx.get(ctx);
  if (existing !== undefined) {
    // Already applied to this ctx: keep the registered section and its state.
    return existing;
  }

  const state = createState();

  const service = {
    /**
     * Build and record the evidence context for a request. The result is
     * immediately reflected in the next systemPrompt.assemble() call.
     */
    prepare(request) {
      const merged = { ...request };
      if (merged.confidenceThreshold === undefined) {
        merged.confidenceThreshold = defaultThreshold;
      }
      const result = buildEvidenceContext(merged);
      state.lastContext = result;
      state.requestCount += 1;
      return result;
    },
    lastContext() {
      return state.lastContext;
    },
    requestCount() {
      return state.requestCount;
    },
    reset() {
      state.lastContext = null;
      state.requestCount = 0;
    },
  };

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 40,
    text: () => {
      if (state.lastContext === null) {
        return 'No region evidence has been prepared for this turn.';
      }
      return state.lastContext.promptText;
    },
  });

  installedByCtx.set(ctx, service);

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, service);
  }

  return service;
}

export default { name, inject, apply };