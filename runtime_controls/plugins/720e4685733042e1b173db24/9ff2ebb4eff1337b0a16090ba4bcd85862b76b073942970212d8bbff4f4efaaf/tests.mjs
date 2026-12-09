// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  installedService,
  binaryEntropy,
  maskConfidence,
  maskBoundingBox,
  renderBinaryMask,
  buildEvidenceContext,
  DEFAULT_CONFIDENCE_THRESHOLD,
  SECTION_NAME,
} from './index.mjs';

const AMBIGUOUS = [0.9, 0.9, 0.9, 0.9];
const AMBIGUOUS_CONFIDENCE = 0.5310044064107189;

test('plugin metadata', () => {
  assert.equal(name, 'care-evidence-context');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(DEFAULT_CONFIDENCE_THRESHOLD, 0.7);
});

test('binaryEntropy: degenerate maps are zero', () => {
  assert.equal(binaryEntropy([0, 0, 0]), 0);
  assert.equal(binaryEntropy([1, 1, 1]), 0);
});

test('binaryEntropy: uniform 0.5 map equals ln 2', () => {
  const h = binaryEntropy([0.5, 0.5, 0.5, 0.5]);
  assert.ok(Math.abs(h - Math.log(2)) < 1e-12);
});

test('binaryEntropy: rejects out-of-range and non-finite values', () => {
  assert.throws(() => binaryEntropy([1.5]), RangeError);
  assert.throws(() => binaryEntropy([-0.1]), RangeError);
  assert.throws(() => binaryEntropy([Number.NaN]), RangeError);
  assert.throws(() => binaryEntropy('nope'), TypeError);
});

test('maskConfidence: saturated map is 1, uniform map is 0', () => {
  assert.equal(maskConfidence([1, 1, 1, 1]), 1);
  assert.equal(maskConfidence([0, 0, 0, 0]), 1);
  assert.ok(Math.abs(maskConfidence([0.5, 0.5])) < 1e-12);
});

test('maskConfidence: probabilistic map lies strictly between 0 and 1', () => {
  const c = maskConfidence(AMBIGUOUS);
  assert.ok(Math.abs(c - AMBIGUOUS_CONFIDENCE) < 1e-12);
  assert.ok(c > 0 && c < 1);
});

test('maskBoundingBox: tight box over >=0.5 pixels', () => {
  const w = 4;
  const h = 3;
  const p = [
    0, 0, 0, 0,
    0, 1, 1, 0,
    0, 0, 0, 0,
  ];
  assert.deepEqual(maskBoundingBox(p, w, h), { x: 1, y: 1, width: 2, height: 1 });
});

test('maskBoundingBox: empty mask returns null', () => {
  assert.equal(maskBoundingBox([0, 0, 0, 0], 2, 2), null);
});

test('maskBoundingBox: rejects size mismatch', () => {
  assert.throws(() => maskBoundingBox([0, 0, 0], 2, 2), RangeError);
  assert.throws(() => maskBoundingBox([0, 0, 0, 0], 0, 2), RangeError);
});

test('renderBinaryMask: thresholding is inclusive at 0.5', () => {
  assert.equal(renderBinaryMask([0.49, 0.5, 0.51]), '011');
});

test('buildEvidenceContext: drops low-confidence masks', () => {
  const result = buildEvidenceContext({
    masks: [
      { name: 'lung', probabilities: [1, 1, 1, 1] },
      { name: 'noise', probabilities: [0.5, 0.5, 0.5, 0.5] },
    ],
    viewType: 'mask',
  });
  assert.deepEqual(result.kept.map((k) => k.name), ['lung']);
  assert.deepEqual(result.dropped.map((d) => d.name), ['noise']);
  assert.equal(result.fallback, false);
  assert.equal(result.viewType, 'mask');
});

test('buildEvidenceContext: falls back to global when all masks dropped', () => {
  const result = buildEvidenceContext({
    masks: [{ name: 'noise', probabilities: [0.5, 0.5] }],
    viewType: 'zoom_in',
    width: 2,
    height: 1,
  });
  assert.equal(result.fallback, true);
  assert.equal(result.viewType, 'global');
  assert.deepEqual(result.imageDescriptors, ['global:all-ones']);
  assert.equal(result.metadataLines.length, 0);
});

test('buildEvidenceContext: metadata line format matches paper', () => {
  const result = buildEvidenceContext({
    masks: [{ name: 'left lung', probabilities: [1, 1] }],
    viewType: 'mask',
  });
  assert.deepEqual(result.metadataLines, ['<image> (instance: left lung, confidence: 100.00%)']);
});

test('buildEvidenceContext: zoom_in requires width and height', () => {
  assert.throws(
    () => buildEvidenceContext({ masks: [{ name: 'a', probabilities: [1] }], viewType: 'zoom_in' }),
    RangeError,
  );
});

test('buildEvidenceContext: zoom_in descriptor carries bounding box', () => {
  const result = buildEvidenceContext({
    masks: [{ name: 'lesion', probabilities: [0, 0, 0, 1] }],
    viewType: 'zoom_in',
    width: 2,
    height: 2,
  });
  assert.deepEqual(result.imageDescriptors, ['zoom_in:lesion:x=1,y=1,w=1,h=1']);
});

test('buildEvidenceContext: rejects unknown view type and bad threshold', () => {
  assert.throws(() => buildEvidenceContext({ masks: [], viewType: 'overlay' }), RangeError);
  assert.throws(() => buildEvidenceContext({ masks: [], confidenceThreshold: 2 }), RangeError);
});

test('buildEvidenceContext: rejects malformed mask entries', () => {
  assert.throws(() => buildEvidenceContext({ masks: [{}] }), TypeError);
  assert.throws(() => buildEvidenceContext({ masks: [{ name: 'x', probabilities: [] }] }), RangeError);
  assert.throws(() => buildEvidenceContext({ masks: 'nope' }), TypeError);
});

test('buildEvidenceContext: threshold filters ambiguous masks by their confidence', () => {
  const masks = [{ name: 'mid', probabilities: AMBIGUOUS }];
  const strict = buildEvidenceContext({ masks, confidenceThreshold: 0.99 });
  const loose = buildEvidenceContext({ masks, confidenceThreshold: 0.01 });
  assert.equal(strict.fallback, true);
  assert.equal(strict.viewType, 'global');
  assert.deepEqual(strict.dropped.map((d) => d.name), ['mid']);
  assert.equal(loose.fallback, false);
  assert.equal(loose.viewType, 'global');
  assert.deepEqual(loose.kept.map((k) => k.name), ['mid']);
});

function makeFakeCtx() {
  const sections = [];
  const provided = new Map();
  return {
    sections,
    provided,
    reflect: {
      get(key) {
        return provided.get(key);
      },
    },
    systemPrompt: {
      section(spec) {
        if (sections.some((s) => s.name === spec.name)) {
          throw new Error(`prompt section "${spec.name}" is already registered`);
        }
        sections.push(spec);
        return () => {};
      },
      assemble() {
        return {
          sections: sections.map((s) => ({
            name: s.name,
            order: s.order,
            text: typeof s.text === 'function' ? s.text() : s.text,
          })),
          contexts: [],
          variables: {},
          tools: [],
        };
      },
    },
    provide(key, value) {
      provided.set(key, value);
    },
  };
}

test('apply: registers prefixed section and service', () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, {});
  assert.equal(ctx.sections.length, 1);
  assert.equal(ctx.sections[0].name, SECTION_NAME);
  assert.ok(SECTION_NAME.startsWith('care-evidence-context:'));
  assert.equal(ctx.provided.get('careEvidenceContext'), service);
  assert.equal(installedService(ctx), service);
});

test('apply: repeated apply on the same ctx reuses the installed section and service', () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, { confidenceThreshold: 0.7 });
  service.prepare({ masks: [{ name: 'lung', probabilities: [1, 1] }], viewType: 'mask' });

  const again = apply(ctx, { confidenceThreshold: 0.7 });
  assert.equal(again, service);
  assert.equal(ctx.sections.length, 1, 're-applying must not register a second prompt section');
  assert.equal(again.requestCount(), 1, 're-applying must not drop prepared state');
  assert.match(ctx.systemPrompt.assemble().sections[0].text, /instance: lung/);
});

test('apply: prepare updates assembled prompt text', () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, { confidenceThreshold: 0.7 });
  const before = ctx.systemPrompt.assemble().sections[0].text;
  assert.match(before, /No region evidence/);
  service.prepare({ masks: [{ name: 'lung', probabilities: [1, 1] }], viewType: 'mask' });
  const after = ctx.systemPrompt.assemble().sections[0].text;
  assert.notEqual(before, after);
  assert.match(after, /instance: lung/);
  assert.match(after, /Selected clue type: mask/);
});

test('apply: prepare replaces the previous context', () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, {});
  service.prepare({ masks: [{ name: 'left lung', probabilities: [1, 1] }], viewType: 'mask' });
  const second = service.prepare({ masks: [{ name: 'noise', probabilities: [0.5, 0.5] }] });
  assert.equal(second.fallback, true);
  const text = ctx.systemPrompt.assemble().sections[0].text;
  assert.equal(text, second.promptText);
  assert.doesNotMatch(text, /left lung/);
  assert.match(text, /falling back to ROI-free global context/);
  assert.equal(service.requestCount(), 2);
  service.reset();
  assert.equal(service.lastContext(), null);
  assert.equal(service.requestCount(), 0);
});

test('apply: config threshold is used when request omits it', () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, { confidenceThreshold: 0.99 });
  const result = service.prepare({ masks: [{ name: 'mid', probabilities: AMBIGUOUS }] });
  assert.equal(result.fallback, true);
  assert.deepEqual(result.dropped.map((d) => d.name), ['mid']);
  const perRequest = service.prepare({
    masks: [{ name: 'mid', probabilities: AMBIGUOUS }],
    confidenceThreshold: 0.1,
  });
  assert.equal(perRequest.fallback, false);
});

test('apply: rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
});

/**
 * Runtime check executed inside a real DSH profile. It binds to the service the
 * host actually installed and to the prompt section the model will see; it must
 * not construct a mock ctx nor apply the plugin a second time.
 */
export async function runtimeCheck(ctx, assertFn) {
  const assert = assertFn || assert;
  assert.ok(ctx && ctx.systemPrompt, 'ctx.systemPrompt is required');

  const service = installedService(ctx);
  assert.ok(service, 'careEvidenceContext service must be installed on the profile');
  assert.equal(typeof service.prepare, 'function');
  assert.equal(typeof service.lastContext, 'function');
  assert.equal(typeof service.requestCount, 'function');
  assert.equal(typeof service.reset, 'function');

  service.reset();
  const sectionsOf = (assembled) => (assembled?.sections ?? []).filter((s) => /care[-_]evidence[-_]context/i.test(s.name));
  const baselineSections = sectionsOf(await ctx.systemPrompt.assemble({}));
  assert.equal(baselineSections.length, 1, 'exactly one evidence section must be registered');
  const baselineText = baselineSections[0].text;
  assert.equal(typeof baselineText, 'string');
  assert.match(baselineText, /No region evidence/);

  const prepared = service.prepare({
    masks: [
      { name: 'left lung', probabilities: [1, 1, 1, 1] },
      { name: 'artifact', probabilities: [0.5, 0.5, 0.5, 0.5] },
    ],
    viewType: 'mask',
  });
  assert.equal(prepared.kept.length, 1);
  assert.equal(prepared.dropped.length, 1);
  assert.equal(prepared.fallback, false);
  assert.deepEqual(prepared.imageDescriptors, ['mask:left lung:1111']);
  assert.equal(service.lastContext(), prepared);
  assert.equal(service.requestCount(), 1);

  const assembled = sectionsOf(await ctx.systemPrompt.assemble({}));
  assert.equal(assembled.length, 1, 'evidence section must stay unique after preparing');
  assert.equal(assembled[0].text, prepared.promptText);
  assert.match(assembled[0].text, /Selected clue type: mask/);
  assert.match(assembled[0].text, /instance: left lung/);
  assert.doesNotMatch(assembled[0].text, /instance: artifact/);

  const fallback = service.prepare({
    masks: [{ name: 'artifact', probabilities: [0.5, 0.5] }],
    viewType: 'zoom_in',
    width: 2,
    height: 1,
  });
  assert.equal(fallback.fallback, true);
  assert.equal(fallback.viewType, 'global');
  assert.deepEqual(fallback.imageDescriptors, ['global:all-ones']);

  const afterFallback = sectionsOf(await ctx.systemPrompt.assemble({}));
  assert.equal(afterFallback.length, 1);
  assert.equal(afterFallback[0].text, fallback.promptText);
  assert.match(afterFallback[0].text, /falling back to ROI-free global context/);
  assert.doesNotMatch(afterFallback[0].text, /left lung/);
  assert.equal(service.requestCount(), 2);

  let rejected = false;
  try {
    service.prepare({ masks: [{ name: 'x', probabilities: [2] }] });
  } catch (err) {
    rejected = err instanceof RangeError;
  }
  assert.equal(rejected, true, 'invalid probability must be rejected');
  assert.equal(service.requestCount(), 2, 'rejected input must not advance the request count');

  service.reset();
  const resetText = sectionsOf(await ctx.systemPrompt.assemble({}))[0].text;
  assert.match(resetText, /No region evidence/);
}