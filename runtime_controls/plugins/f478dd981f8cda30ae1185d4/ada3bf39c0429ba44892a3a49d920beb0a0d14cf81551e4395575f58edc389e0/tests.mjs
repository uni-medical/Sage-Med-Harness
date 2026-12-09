// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  contentKey,
  downsampleIndices,
  shapeTimeSeries,
  trapezoidAuc,
  createStore,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'toxmcp-context-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('contentKey is deterministic and order-insensitive for object keys', () => {
  const a = contentKey('x', { b: 2, a: 1 });
  const b = contentKey('x', { a: 1, b: 2 });
  assert.equal(a, b);
  assert.notEqual(a, contentKey('y', { a: 1, b: 2 }));
});

test('contentKey rejects empty kind', () => {
  assert.throws(() => contentKey('', { a: 1 }), TypeError);
});

test('downsampleIndices keeps endpoints and respects cap', () => {
  const idx = downsampleIndices(100, 10);
  assert.equal(idx[0], 0);
  assert.equal(idx[idx.length - 1], 99);
  assert.ok(idx.length <= 10);
  for (let i = 1; i < idx.length; i += 1) assert.ok(idx[i] > idx[i - 1]);
});

test('downsampleIndices returns all when cap exceeds length', () => {
  assert.deepEqual(downsampleIndices(3, 10), [0, 1, 2]);
});

test('downsampleIndices rejects non-positive input', () => {
  assert.throws(() => downsampleIndices(0, 5), RangeError);
  assert.throws(() => downsampleIndices(5, 0), RangeError);
});

test('shapeTimeSeries preserves extrema and reports lengths', () => {
  const x = Array.from({ length: 200 }, (_, i) => i);
  const y = x.map((v) => Math.sin(v / 10));
  y[137] = 5;
  y[42] = -5;
  const out = shapeTimeSeries({ x, y }, 20);
  assert.equal(out.originalLength, 200);
  assert.ok(out.sampledLength <= 22);
  assert.equal(out.extrema.max, 5);
  assert.equal(out.extrema.min, -5);
  assert.equal(out.extrema.minIndex, 42);
  assert.equal(out.extrema.maxIndex, 137);
  assert.ok(out.y.includes(5));
  assert.ok(out.y.includes(-5));
  assert.equal(out.x[0], 0);
  assert.equal(out.x[out.x.length - 1], 199);
});

test('shapeTimeSeries rejects mismatched or empty series', () => {
  assert.throws(() => shapeTimeSeries({ x: [1, 2], y: [1] }), RangeError);
  assert.throws(() => shapeTimeSeries({ x: [], y: [] }), RangeError);
  assert.throws(() => shapeTimeSeries({ x: [1, 2], y: [1, NaN] }), TypeError);
  assert.throws(() => shapeTimeSeries({ x: [1, 2], y: [1, 2] }, 0), RangeError);
});

test('trapezoidAuc matches analytic integral of a line', () => {
  const x = [0, 1, 2, 3];
  const y = [0, 2, 4, 6];
  assert.equal(trapezoidAuc(x, y), 9);
});

test('trapezoidAuc rejects short input', () => {
  assert.throws(() => trapezoidAuc([0], [1]), RangeError);
});

test('store claim-check returns reference not payload', () => {
  const store = createStore();
  const ref = store.putArtifact('matrix', { rows: [[1, 2], [3, 4]] });
  assert.match(ref.id, /^art_/);
  const got = store.getArtifact(ref.id);
  assert.deepEqual(got.payload, { rows: [[1, 2], [3, 4]] });
  assert.throws(() => store.getArtifact('art_missing'), /unknown artifact/);
});

test('store job lifecycle and validation', () => {
  const store = createStore();
  const job = store.createJob('pbpk-run');
  assert.equal(job.status, 'pending');
  const running = store.updateJob(job.jobId, { status: 'running', progress: 0.5 });
  assert.equal(running.progress, 0.5);
  assert.throws(() => store.updateJob(job.jobId, { status: 'bogus' }), RangeError);
  assert.throws(() => store.updateJob(job.jobId, { progress: 2 }), RangeError);
  assert.throws(() => store.getJob('job_missing'), /unknown job/);
});

test('store cache reuses identical payloads', () => {
  const store = createStore();
  const ref = store.putArtifact('httk', { css: 16.08 });
  store.cachePut('httk', { css: 16.08 }, ref.id);
  const hit = store.cacheGet('httk', { css: 16.08 });
  assert.equal(hit.artifactRef, ref.id);
  assert.equal(store.cacheGet('httk', { css: 99 }), null);
});

test('store evicts beyond capacity', () => {
  const store = createStore({ maxArtifacts: 2 });
  store.putArtifact('a', 1);
  store.putArtifact('a', 2);
  store.putArtifact('a', 3);
  assert.equal(store.stats().artifacts, 2);
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
});

test('apply registers a policy section and a live directory context', () => {
  const sections = [];
  const contexts = [];
  const fakeCtx = {
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
  };
  const svc = apply(fakeCtx, { maxPoints: 10 });
  assert.equal(sections.length, 1);
  assert.equal(contexts.length, 1);
  assert.equal(sections[0].name, 'toxmcpCtx.policy');
  assert.equal(contexts[0].name, 'toxmcpCtx.directory');
  assert.match(sections[0].text(), /Cite artifact ids instead of restating full payloads/);
  const summary = svc.claimCheck('matrix', { rows: [[1]] });
  assert.match(summary.artifactId, /^art_/);
  assert.deepEqual(summary.fields, ['rows']);
  assert.match(contexts[0].text(), /Artifacts stored: 1/);
  assert.match(contexts[0].text(), /Jobs tracked: 0; cache entries: 0/);
});

test('apply is idempotent on the already-installed context', () => {
  const sections = [];
  const contexts = [];
  const fakeCtx = {
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
  };
  const first = apply(fakeCtx, { maxPoints: 10 });
  const second = apply(fakeCtx, { maxPoints: 3 });
  assert.equal(second, first, 'second apply must reuse the installed service');
  assert.equal(sections.length, 1, 'policy section must not be duplicated');
  assert.equal(contexts.length, 1, 'directory context must not be duplicated');
  const summary = first.claimCheck('matrix', { rows: [[1]] });
  assert.match(contexts[0].text(), /Artifacts stored: 1/);
  assert.ok(contexts[0].text().includes(summary.artifactId));
});

/**
 * Native profile self-check. The host has already loaded this plugin, so the
 * check must exercise the installed service and the real prompt assembly
 * instead of applying the plugin a second time (duplicate prompt names are
 * rejected by the host).
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'ctx.systemPrompt.assemble required');

  const svc = ctx.reflect.get('toxmcpCtxService');
  assert.ok(svc && svc.store, 'installed toxmcpCtxService must be available');
  assert.equal(ctx.reflect.get('toxmcpCtxService'), svc, 'the live installed service must be reused');

  // Claim-check: summary + reference id only, full payload server-side.
  const rawMatrix = {
    marker: 'RAW_RUNTIME_SENTINEL_c41a',
    rows: Array.from({ length: 6 }, (_, i) => [i, i * 2]),
    note: 'read-across evidence matrix',
  };
  const summary = svc.claimCheck('readAcrossMatrix', rawMatrix, { source: 'runtimeCheck' });
  assert.match(summary.artifactId, /^art_[0-9a-f-]+$/);
  assert.equal(summary.kind, 'readAcrossMatrix');
  assert.equal(typeof summary.key, 'string');
  assert.equal(Object.hasOwn(summary, 'payload'), false);
  assert.equal(JSON.stringify(summary).includes('RAW_RUNTIME_SENTINEL_c41a'), false);
  assert.deepEqual(summary.fields, ['marker', 'note', 'rows']);
  const stored = svc.store.getArtifact(summary.artifactId);
  assert.deepEqual(stored.payload, rawMatrix);
  assert.throws(() => svc.store.getArtifact('art_runtime_missing'), /unknown artifact/);

  // Deterministic downsampling: endpoints + extrema, full-resolution artifact.
  const series = {
    x: Array.from({ length: 120 }, (_, i) => i * 0.5),
    y: Array.from({ length: 120 }, (_, i) => Math.cos(i / 7)),
  };
  const shapedRef = svc.shapeAndStore('pbpkTimeSeries', series, { source: 'runtimeCheck' });
  assert.equal(shapedRef.shaped.originalLength, 120);
  assert.equal(shapedRef.shaped.downsampled, true);
  assert.ok(shapedRef.shaped.sampledLength < 120, 'series was downsampled');
  assert.equal(shapedRef.shaped.x[0], 0);
  assert.equal(shapedRef.shaped.x[shapedRef.shaped.x.length - 1], 59.5);
  assert.equal(svc.store.getArtifact(shapedRef.artifactId).payload.x.length, 120);
  assert.throws(() => svc.shapeTimeSeries({ x: [1, 2], y: [1] }, 2), RangeError);
  assert.throws(() => svc.shapeTimeSeries({ x: [], y: [] }, 2), RangeError);

  // Job lifecycle and polling.
  const job = svc.store.createJob('pbpk');
  assert.equal(job.status, 'pending');
  svc.store.updateJob(job.jobId, { status: 'running', progress: 0.25 });
  assert.equal(svc.store.getJob(job.jobId).progress, 0.25);
  assert.throws(() => svc.store.getJob('job_runtime_missing'), /unknown job/);
  assert.throws(() => svc.store.updateJob(job.jobId, { progress: 2 }), RangeError);

  // Structured-output cache reuses an existing artifact by reference.
  const httkRaw = { cssPerMgKgDay: 16.08, halfLife: 488 };
  const httkRef = svc.store.putArtifact('httk', httkRaw);
  const cached = svc.store.cachePut('httk', httkRaw, httkRef.id);
  assert.equal(cached.artifactRef, httkRef.id);
  assert.equal(svc.store.cacheGet('httk', httkRaw).artifactRef, httkRef.id);
  assert.equal(svc.store.cacheGet('httk', { cssPerMgKgDay: 99 }), null);

  // Real prompt assembly must expose the live state on the next assembly.
  const beforeArtifacts = svc.store.stats().artifacts;
  const assembled = await ctx.systemPrompt.assemble({});
  const text = [
    ...((assembled && assembled.sections) || []),
    ...((assembled && assembled.contexts) || []),
  ].map((part) => part.text).join('\n');
  assert.ok(text.length > 0, 'assembled prompt must have text');
  assert.match(text, /Artifacts stored: \d+/);
  assert.match(text, /Jobs tracked: \d+; cache entries: \d+/);
  assert.ok(text.includes(summary.artifactId), 'new artifact id visible after assemble');
  assert.equal(text.includes('RAW_RUNTIME_SENTINEL_c41a'), false);
  assert.match(text, /Cite artifact ids instead of restating full payloads/);
  assert.match(text, /downsampled for inspection/i);
  assert.match(text, /jobId to poll/i);

  const later = svc.claimCheck('populationSimulation', { subjects: 3, cmax: [1, 2, 3] });
  const statsNow = svc.store.stats();
  assert.equal(statsNow.artifacts, beforeArtifacts + 1, 'new artifact must change real store state');
  const assembledAgain = await ctx.systemPrompt.assemble({});
  const textAgain = [
    ...((assembledAgain && assembledAgain.sections) || []),
    ...((assembledAgain && assembledAgain.contexts) || []),
  ].map((part) => part.text).join('\n');
  assert.ok(textAgain.includes(later.artifactId), 'state change must be visible on the next assembly');
  assert.ok(textAgain.includes(`Artifacts stored: ${statsNow.artifacts}`));
  assert.ok(textAgain.includes(`Jobs tracked: ${statsNow.jobs}; cache entries: ${statsNow.cache}`));
}