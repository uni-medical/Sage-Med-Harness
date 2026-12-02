// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PREFIX,
  EvidenceMemory,
  accumulateConfidence,
  apply,
  estimateConfidence,
  floorToQuantum,
  name,
  pairKey,
  tripleKey,
} from './index.mjs';
import defaultExport from './index.mjs';

const EDGE_LINE = /Evidence memory: (\d+) relation edges/;
const PROVENANCE_LINE = /edges with PubMed provenance: (\d+)/;

function edgeCountOf(text) {
  const match = EDGE_LINE.exec(text);
  assert.ok(match, `runtime context must report the edge count: ${text}`);
  return Number(match[1]);
}

function provenanceCountOf(text) {
  const match = PROVENANCE_LINE.exec(text);
  assert.ok(match, `runtime context must report provenance: ${text}`);
  return Number(match[1]);
}

/**
 * Minimal Cordis-like host used to exercise the real registration path: a
 * system-prompt service that re-evaluates context providers on every assembly.
 */
function createHost() {
  const providers = [];
  const services = new Map();
  const cleanups = [];
  const host = {
    systemPrompt: {
      context(spec) {
        providers.push(spec);
        return {
          dispose() {
            const index = providers.indexOf(spec);
            if (index >= 0) providers.splice(index, 1);
          },
        };
      },
      assemble() {
        return {
          contexts: providers.map((provider) => ({
            name: provider.name,
            order: provider.order,
            text: typeof provider.text === 'function' ? provider.text({}) : provider.text,
          })),
        };
      },
    },
    provide(serviceName, value) {
      services.set(serviceName, value);
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    },
    reflect: {
      get(serviceName) {
        return services.get(serviceName);
      },
    },
    get(serviceName) {
      return services.get(serviceName);
    },
  };
  return {
    ctx: host,
    providers,
    services,
    cleanups,
    text() {
      return host.systemPrompt.assemble().contexts.map((context) => context.text).join('\n');
    },
  };
}

test('floorToQuantum floors to the lower 0.05 grid', () => {
  assert.equal(floorToQuantum(0.65), 0.65);
  assert.equal(floorToQuantum(0.6999), 0.65);
  assert.equal(floorToQuantum(1), 1);
  assert.equal(floorToQuantum(0), 0);
  assert.throws(() => floorToQuantum(1.5), RangeError);
});

test('estimateConfidence keeps the 0.6 grid boundary and counts each run once', () => {
  const triple = { head: 'TP53', relation: 'Associate', tail: 'MDM2' };
  const runs = (support, noisePerRun = 0) =>
    Array.from({ length: 20 }, (_, index) => {
      const run = index < support ? [{ ...triple }] : [];
      // A duplicated mention inside one run must not count as extra support.
      if (index < support) {
        for (let n = 0; n < noisePerRun; n += 1) run.push({ ...triple });
      }
      return run;
    });

  const keptBoundary = estimateConfidence(runs(13));
  assert.equal(keptBoundary.kept.length, 1);
  assert.equal(keptBoundary.kept[0].confidence, 0.65);
  assert.equal(keptBoundary.dropped.length, 0);

  const dropped = estimateConfidence(runs(11));
  assert.equal(dropped.kept.length, 0);
  assert.equal(dropped.dropped[0].confidence, 0.55);

  const inclusive = estimateConfidence(runs(12));
  assert.equal(inclusive.kept.length, 1);
  assert.equal(inclusive.kept[0].confidence, 0.6);

  const deduped = estimateConfidence(runs(12, 2));
  assert.equal(deduped.kept.length, 1);
  assert.equal(deduped.kept[0].confidence, 0.6);
  assert.equal(deduped.kept[0].count, 12);

  const raisedThreshold = estimateConfidence(runs(13), { minConfidence: 0.7 });
  assert.equal(raisedThreshold.kept.length, 0);
  assert.equal(raisedThreshold.dropped[0].confidence, 0.65);

  assert.deepEqual(estimateConfidence([]), { kept: [], dropped: [] });
});

test('accumulateConfidence reinforces monotonically', () => {
  assert.equal(accumulateConfidence(0.7, 0.9), 0.97);
  assert.equal(accumulateConfidence(0.97, 0.5), 0.985);
  assert.equal(accumulateConfidence(0.5, 0.97), 0.985);
  assert.throws(() => accumulateConfidence(1.2, 0.5), RangeError);
});

test('observe inserts, reinforces with provenance, and discards below threshold', () => {
  const memory = new EvidenceMemory();
  const first = memory.observe({
    head: 'TP53',
    relation: 'Associate',
    tail: 'MDM2',
    confidence: 0.7,
    pmid: '10691132',
    timestamp: '2000-01-01T00:00:00.000Z',
  });
  assert.equal(first.status, 'inserted');

  const reinforced = memory.observe({
    head: 'TP53',
    relation: 'associate',
    tail: 'MDM2',
    confidence: 0.9,
    pmid: 10494624,
    timestamp: '1999-06-01T00:00:00.000Z',
  });
  assert.equal(reinforced.status, 'reinforced');
  assert.equal(reinforced.confidence, 0.97);

  const repeated = memory.observe({
    head: 'TP53',
    relation: 'Associate',
    tail: 'MDM2',
    confidence: 0.5,
    pmid: '10691132',
    timestamp: '2001-01-01T00:00:00.000Z',
  });
  assert.equal(repeated.status, 'reinforced');
  assert.equal(repeated.confidence, 0.985);

  const edge = memory.get('TP53', 'associate', 'MDM2');
  assert.ok(edge);
  assert.deepEqual(edge.pmids, ['10691132', '10494624']);
  assert.equal(edge.timestamp, '2001-01-01T00:00:00.000Z');
  assert.equal(edge.observations, 3);
  assert.equal(edge.hasProvenance, true);

  assert.equal(
    memory.observe({ head: 'EGFR', relation: 'Treat', tail: 'Edema', confidence: 0.6 }).status,
    'inserted',
  );
  assert.equal(
    memory.observe({ head: 'KRAS', relation: 'Treat', tail: 'Edema', confidence: 0.55 }).status,
    'discarded',
  );

  const stats = memory.stats();
  assert.equal(stats.edges, 2);
  assert.equal(stats.observations, 5);
  assert.equal(stats.reinforcements, 2);
  assert.equal(stats.discarded, 1);
  assert.equal(stats.edgesWithProvenance, 1);
  assert.equal(stats.pendingConflicts, 0);
});

test('observe validates its input instead of guessing', () => {
  const memory = new EvidenceMemory();
  assert.throws(
    () => memory.observe({ head: 'TP53', relation: 'Associate', tail: 'MDM2', confidence: 5 }),
    RangeError,
  );
  assert.throws(
    () =>
      memory.observe({
        head: 'TP53',
        relation: 'Associate',
        tail: 'MDM2',
        confidence: 0.5,
        timestamp: 'not-a-date',
      }),
    TypeError,
  );
  assert.throws(
    () => memory.observe({ head: 'TP53', relation: 'Associate', tail: 'MDM2', confidence: 0.5, pmid: -1 }),
    RangeError,
  );
  assert.throws(() => memory.observe({ head: '', relation: 'Associate', tail: 'MDM2', confidence: 0.5 }), TypeError);
});

test('a differing relation on the same pair is held as a pending conflict', () => {
  const memory = new EvidenceMemory();
  memory.observe({
    head: 'TP53',
    relation: 'Associate',
    tail: 'MDM2',
    confidence: 0.7,
    pmid: '10691132',
    timestamp: '2000-01-01T00:00:00.000Z',
  });
  memory.observe({
    head: 'TP53',
    relation: 'Associate',
    tail: 'MDM2',
    confidence: 0.9,
    timestamp: '2000-01-01T00:00:00.000Z',
  });
  memory.observe({
    head: 'TP53',
    relation: 'Associate',
    tail: 'MDM2',
    confidence: 0.5,
    timestamp: '2000-01-01T00:00:00.000Z',
  });
  assert.equal(tripleKey('TP53', 'Associate', 'MDM2'), tripleKey(' TP53 ', 'associate', 'MDM2'));
  assert.equal(pairKey('TP53', 'MDM2'), pairKey(' TP53', 'MDM2 '));

  const incoming = memory.observe({
    head: 'TP53',
    relation: 'Negative_Correlate',
    tail: 'MDM2',
    confidence: 0.8,
    timestamp: '2001-01-01T00:00:00.000Z',
  });
  assert.equal(incoming.status, 'conflict');
  assert.equal(incoming.conflict.existing.length, 1);
  assert.equal(incoming.conflict.existing[0].relation, 'Associate');
  assert.equal(incoming.conflict.existing[0].confidence, 0.985);
  assert.equal(incoming.conflict.incoming.relation, 'Negative_Correlate');
  assert.equal(incoming.conflict.incoming.confidence, 0.8);

  // Only the committed relation participates in retrieval.
  assert.equal(memory.size(), 1);
  assert.equal(memory.get('TP53', 'Negative_Correlate', 'MDM2'), null);

  const pending = memory.pendingConflicts();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].existing[0].relation, 'Associate');
  assert.equal(pending[0].incoming[0].relation, 'Negative_Correlate');
  assert.equal(memory.stats().pendingConflicts, 1);
  assert.equal(memory.stats().edges, 1);

  const summary = memory.renderSummary();
  assert.match(summary, /Evidence memory: 1 relation edges/);
  assert.match(summary, /Pending relation conflicts: 1/);
  assert.ok(summary.includes('TP53'));
  assert.ok(summary.includes('MDM2'));
  assert.ok(summary.includes('Negative_Correlate'));
  assert.ok(summary.includes('0.985'));
  assert.ok(summary.includes('0.8'));
  assert.ok(summary.includes('2000-01-01T00:00:00.000Z'));
  assert.ok(summary.includes('2001-01-01T00:00:00.000Z'));
});

test('resolveConflict keeps the existing relation unchanged', () => {
  const memory = new EvidenceMemory();
  memory.observe({ head: 'TP53', relation: 'Associate', tail: 'MDM2', confidence: 0.8, pmid: '1' });
  memory.observe({
    head: 'TP53',
    relation: 'Negative_Correlate',
    tail: 'MDM2',
    confidence: 0.8,
    pmid: '2',
  });

  const resolved = memory.resolveConflict('TP53', 'MDM2', 'Associate');
  assert.equal(resolved.kept.relation, 'Associate');
  assert.equal(resolved.kept.confidence, 0.8);
  assert.equal(resolved.removed.length, 1);
  assert.equal(resolved.removed[0].relation, 'Negative_Correlate');
  assert.deepEqual(memory.get('TP53', 'Associate', 'MDM2').pmids, ['1']);
  assert.equal(memory.pendingConflicts().length, 0);
  assert.equal(memory.stats().pendingConflicts, 0);
  assert.equal(memory.size(), 1);
});

test('resolveConflict commits the incoming relation and preserves provenance', () => {
  const memory = new EvidenceMemory();
  memory.observe({
    head: 'TP53',
    relation: 'Associate',
    tail: 'MDM2',
    confidence: 0.8,
    pmid: '10691132',
    timestamp: '2000-01-01T00:00:00.000Z',
  });
  memory.observe({
    head: 'TP53',
    relation: 'Negative_Correlate',
    tail: 'MDM2',
    confidence: 0.8,
    timestamp: '2001-01-01T00:00:00.000Z',
  });

  // A relation that is neither the live edge nor a recorded candidate cannot
  // adjudicate anything.
  assert.throws(() => memory.resolveConflict('TP53', 'MDM2', 'Treat'), /not part of the pending conflict/);

  const resolved = memory.resolveConflict('TP53', 'MDM2', 'Negative_Correlate');
  assert.equal(resolved.kept.relation, 'Negative_Correlate');
  assert.equal(resolved.removed.length, 1);
  assert.equal(resolved.removed[0].relation, 'Associate');
  assert.equal(memory.size(), 1);
  assert.equal(memory.get('TP53', 'Associate', 'MDM2'), null);

  const replacement = memory.get('TP53', 'Negative_Correlate', 'MDM2');
  assert.ok(replacement);
  assert.equal(replacement.confidence, 0.8);
  // The replaced relation's provenance still supports the entity pair, and the
  // replacement inherits the newest publication timestamp.
  assert.deepEqual(replacement.pmids, ['10691132']);
  assert.equal(replacement.timestamp, '2001-01-01T00:00:00.000Z');
  assert.equal(memory.stats().edgesWithProvenance, 1);
  assert.equal(memory.stats().edges, 1);
  assert.equal(memory.pendingConflicts().length, 0);

  const summary = memory.renderSummary();
  assert.match(summary, /Evidence memory: 1 relation edges/);
  assert.match(summary, /edges with PubMed provenance: 1/);
  assert.ok(!/Pending relation conflicts/.test(summary));
});

test('resolveConflict rejects pairs without a pending conflict', () => {
  const memory = new EvidenceMemory();
  assert.throws(() => memory.resolveConflict('NoHead', 'NoTail', 'Treat'), /no conflict recorded/);
  memory.observe({ head: 'TP53', relation: 'Associate', tail: 'MDM2', confidence: 0.8 });
  assert.throws(() => memory.resolveConflict('TP53', 'MDM2', 'Treat'), /no conflict recorded/);
});

test('apply registers one dynamic context and the adjudication service', () => {
  const host = createHost();
  const service = apply(host.ctx, { order: 45 });

  assert.equal(host.providers.length, 1);
  assert.equal(host.providers[0].name, `${PREFIX}.evidence`);
  assert.equal(host.providers[0].order, 45);
  assert.equal(typeof host.providers[0].text, 'function');
  assert.equal(host.services.get(PREFIX), service);
  assert.equal(host.ctx.reflect.get(PREFIX), service);
  assert.ok(service.memory instanceof EvidenceMemory);
  for (const method of ['observe', 'estimateConfidence', 'resolveConflict', 'stats', 'renderSummary', 'pendingConflicts']) {
    assert.equal(typeof service[method], 'function');
  }

  const baseline = host.text();
  assert.match(baseline, /Evidence memory: 0 relation edges/);
  assert.match(baseline, /edges with PubMed provenance: 0/);
  assert.ok(!baseline.includes('Pending relation conflicts'));

  service.observe({ head: 'TP53', relation: 'Associate', tail: 'MDM2', confidence: 0.7, pmid: '10691132' });
  const afterInsert = host.text();
  assert.match(afterInsert, /Evidence memory: 1 relation edges/);
  assert.match(afterInsert, /edges with PubMed provenance: 1/);

  service.observe({ head: 'TP53', relation: 'Negative_Correlate', tail: 'MDM2', confidence: 0.8, timestamp: '2001-01-01T00:00:00.000Z' });
  const afterConflict = host.text();
  assert.match(afterConflict, /Pending relation conflicts: 1/);
  assert.ok(afterConflict.includes('Negative_Correlate'));
  assert.ok(afterConflict.includes('TP53'));
  assert.equal(edgeCountOf(afterConflict), 1);

  service.resolveConflict('TP53', 'MDM2', 'Negative_Correlate');
  const afterAdjudication = host.text();
  assert.ok(!/Pending relation conflicts/.test(afterAdjudication));
  assert.equal(edgeCountOf(afterAdjudication), 1);
  assert.equal(provenanceCountOf(afterAdjudication), 1);
  assert.ok(!afterAdjudication.includes('Associate'));
});

test('apply refuses a host without the system-prompt service', () => {
  assert.throws(() => apply({}), /systemPrompt/);
  assert.throws(() => apply({ systemPrompt: {} }), /systemPrompt/);
});

test('named and default exports agree', () => {
  assert.equal(name, 'medkgent-evidence-memory');
  assert.equal(defaultExport.name, name);
  assert.deepEqual(defaultExport.inject, ['systemPrompt']);
  assert.equal(typeof defaultExport.apply, 'function');
});

test('native runtimeCheck passes with empty install-probe helpers', async () => {
  const host = createHost();
  apply(host.ctx, {});
  const result = await runtimeCheck(host.ctx, assert, {});
  assert.equal(result.ok, true);

  const withRole = createHost();
  apply(withRole.ctx, {});
  await runtimeCheck(withRole.ctx, assert, { role: 'contextMemory', entryId: 'probe-entry' });
  await assert.rejects(runtimeCheck(withRole.ctx, assert, { role: 'evaluationFeedback' }));
});

/**
 * Native contract check executed by the DSH install probe as
 * `runtimeCheck(ctx, assert, meta)`. `meta` may be empty during installation, so
 * this function must establish the service through the host itself instead of
 * relying on role or entry identifiers.
 */
export async function runtimeCheck(ctx, assert, meta = {}) {
  if (meta && meta.role !== undefined) {
    assert.equal(meta.role, 'contextMemory');
  }
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires a host context');
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'host must expose systemPrompt.assemble');

  const service = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get(PREFIX) : ctx.get?.(PREFIX);
  assert.ok(service, `${PREFIX} service must be provided to the host`);
  for (const method of ['observe', 'estimateConfidence', 'resolveConflict', 'stats', 'renderSummary']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }

  // systemPrompt.assemble is async in the real host; the probe awaits this
  // helper, so tolerate both an assembled object and a promise of one.
  const text = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    const contexts = Array.isArray(assembled && assembled.contexts) ? assembled.contexts : [];
    return contexts
      .filter((context) => context && context.name === `${PREFIX}.evidence`)
      .map((context) => context.text)
      .join('\n');
  };

  const tag = `NativeProbe${Date.now().toString(36)}`;
  const tail = 'Edema';
  const baseline = await text();
  assert.match(baseline, /Evidence memory: \d+ relation edges/);
  const baseEdges = edgeCountOf(baseline);
  const baseProvenance = provenanceCountOf(baseline);

  const inserted = service.observe({
    head: tag,
    relation: 'Treat',
    tail,
    confidence: 0.7,
    pmid: '10691132',
    timestamp: '2000-01-01T00:00:00.000Z',
  });
  assert.equal(inserted.status, 'inserted');
  const reinforced = service.observe({
    head: tag,
    relation: 'Treat',
    tail,
    confidence: 0.9,
    timestamp: '2001-01-01T00:00:00.000Z',
  });
  assert.equal(reinforced.status, 'reinforced');
  assert.equal(reinforced.confidence, 0.97);

  const promoted = await text();
  assert.equal(edgeCountOf(promoted), baseEdges + 1);
  assert.equal(provenanceCountOf(promoted), baseProvenance + 1);
  assert.ok(promoted.includes(tag));
  assert.ok(promoted.includes('0.970'));

  const conflict = service.observe({
    head: tag,
    relation: 'Negative_Correlate',
    tail,
    confidence: 0.8,
    timestamp: '2002-01-01T00:00:00.000Z',
  });
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.conflict.existing[0].relation, 'Treat');

  const pending = await text();
  assert.match(pending, /Pending relation conflicts: 1/);
  assert.ok(pending.includes('Negative_Correlate'));
  assert.ok(pending.includes('Treat'));
  assert.ok(pending.includes('0.800'));
  assert.ok(pending.includes('0.970'));
  assert.ok(pending.includes('2001-01-01'));
  assert.ok(pending.includes('2002-01-01'));

  const resolved = service.resolveConflict(tag, tail, 'Negative_Correlate');
  assert.equal(resolved.kept.relation, 'Negative_Correlate');
  assert.equal(service.stats().pendingConflicts, 0);

  const adjudicated = await text();
  assert.ok(!/Pending relation conflicts/.test(adjudicated));
  assert.equal(edgeCountOf(adjudicated), baseEdges + 1);
  assert.equal(provenanceCountOf(adjudicated), baseProvenance + 1);
  assert.ok(adjudicated.includes('NativeProbe'));
  assert.ok(!adjudicated.includes(`${tag} | ${tail}:`));

  assert.throws(
    () => service.observe({ head: tag, relation: 'Treat', tail: `${tag}-Bad`, confidence: 5 }),
    RangeError,
  );
  assert.throws(
    () =>
      service.observe({
        head: tag,
        relation: 'Treat',
        tail: `${tag}-Bad`,
        confidence: 0.5,
        timestamp: 'not-a-date',
      }),
    TypeError,
  );

  return { ok: true, edgeCount: service.stats().edges };
}