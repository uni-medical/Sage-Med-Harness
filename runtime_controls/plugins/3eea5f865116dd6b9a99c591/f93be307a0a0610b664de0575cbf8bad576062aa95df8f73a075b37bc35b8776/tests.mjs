// LOCKED: false
// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  pooledNoise,
  evaluatePromotion,
  resolveConfirmation,
  rankDirections,
  createGate,
  apply,
  name,
  inject,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
});

test('apply registers the evaluation service', async () => {
  const provided = new Map();
  const listeners = [];
  const ctx = {
    provide: (key, value) => provided.set(key, value),
    on: (event, listener) => listeners.push([event, listener]),
    loader: { import: async () => ({ appendPluginRecord: () => 0 }) },
  };
  const returned = await apply(ctx, { defaultNoiseBand: 0.01 });
  assert.equal(returned, undefined, 'apply must resolve to nothing so cordis accepts the fiber');
  const service = provided.get('autoscientistsEvalGate');
  assert.ok(service, 'apply must publish the service through provide()');
  for (const method of [
    'setChampion',
    'submit',
    'snapshot',
    'rankedDirections',
    'recordPair',
    'publishChampion',
    'publishExperiment',
  ]) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }
  assert.equal(listeners.length, 1);
  assert.equal(listeners[0][0], 'session/event');
});

test('apply requires the host loader and the native session module', async () => {
  await assert.rejects(() => apply({}, {}), TypeError);
  await assert.rejects(() => apply({ provide() {} }, {}), TypeError);
  await assert.rejects(
    () => apply({ provide() {}, loader: { import: async () => ({}) } }, {}),
    TypeError
  );
});

// Stand-in for the host commit path: records the ignorable plugin record and synchronously
// notifies the same `session/event` listeners the host invokes after a commit, so the
// publisher/observer pair is exercised without a real Profile.
function fakeHost() {
  const events = [];
  const listeners = [];
  const appendPluginRecord = (session, type, data) => {
    const event = { type, seq: events.length, data: JSON.parse(JSON.stringify(data)), ignorable: true };
    events.push(event);
    for (const [name, listener] of listeners) {
      if (name === 'session/event') listener(session, event);
    }
    return event.seq;
  };
  return {
    events,
    listeners,
    appendPluginRecord,
    ctx: {
      provide() {},
      on(name, listener) {
        listeners.push([name, listener]);
      },
      loader: {
        async import(specifier) {
          assert.equal(specifier, '@deepseek-ai/dsh-session');
          return { appendPluginRecord };
        },
      },
    },
  };
}

test('service publishers commit one record and fold it exactly once', async () => {
  const host = fakeHost();
  const provided = new Map();
  await apply({ ...host.ctx, provide: (key, value) => provided.set(key, value) }, { defaultNoiseBand: 0.01 });
  const service = provided.get('autoscientistsEvalGate');
  const session = { id: 'session-1' };

  assert.equal(service.publishChampion(session, 1.0), 1.0);
  assert.equal(host.events.length, 1, 'publishChampion must commit exactly one record');
  assert.equal(host.events[0].type, 'plugin:autoscientists-eval-gate/champion');
  assert.equal(host.events[0].ignorable, true, 'the record must be skippable by older readers');
  assert.deepEqual(host.events[0].data, { value: 1.0 });
  let snap = service.snapshot();
  assert.equal(snap.champion, 1.0);
  assert.equal(snap.decisions.length, 0, 'a champion record is not an experiment decision');

  const promoted = service.publishExperiment(session, { candidate: 1.5, axis: 'lr', direction: 'up' });
  assert.equal(promoted.decision, 'promote');
  snap = service.snapshot();
  assert.equal(snap.log.length, 1, 'the global observer must not double-apply the published record');
  assert.equal(snap.decisions.length, 1);
  assert.equal(snap.champion, 1.5);
  assert.equal(host.events.length, 2);
  assert.equal(host.events[1].type, 'plugin:autoscientists-eval-gate/experiment');
  assert.equal(host.events[1].ignorable, true);
  assert.deepEqual(host.events[1].data, { candidate: 1.5, axis: 'lr', direction: 'up' });

  // Replaying the same committed sequence (as a resume would) must not create a second decision.
  for (const [name, listener] of host.listeners) {
    if (name === 'session/event') listener(session, host.events[1]);
  }
  assert.equal(service.snapshot().log.length, 1, 'a replayed sequence is folded once');
});

test('publishers reject malformed input without committing records', () => {
  const committed = [];
  const gate = createGate(
    { defaultNoiseBand: 0.01 },
    {
      appendPluginRecord(session, type, data) {
        committed.push({ type, data });
        return committed.length - 1;
      },
    }
  );
  const session = { id: 'session-2' };
  gate.setChampion(1.0);
  assert.throws(() => gate.publishChampion(session, NaN), TypeError);
  assert.throws(() => gate.publishExperiment(session, { candidate: 'not-a-number', axis: 'lr', direction: 'up' }), TypeError);
  assert.throws(() => gate.publishExperiment(session, {}), TypeError);
  assert.throws(() => gate.publishExperiment(session, { candidate: 1.5, axis: 'lr' }), TypeError);
  assert.equal(committed.length, 0, 'rejected input must not reach the Session log');
  assert.equal(gate.snapshot().log.length, 0);
  assert.equal(gate.snapshot().champion, 1.0);
  assert.throws(
    () => createGate().publishChampion(session, 1),
    /appendPluginRecord/,
    'publishing without the host commit function must fail loudly'
  );
});

test('publishing on a detached session still feeds the gate once', () => {
  const gate = createGate(
    { defaultNoiseBand: 0.01 },
    {
      appendPluginRecord() {
        // The host detaches a Session when its store attachment ends; the object stays usable
        // for reading but rejects further appends.
        throw new Error('session "detached" cannot append outside a SessionStore');
      },
    }
  );
  const session = { id: 'detached' };
  assert.equal(gate.publishChampion(session, 0.5), 0.5);
  const promoted = gate.publishExperiment(session, { candidate: 0.75, axis: 'lr', direction: 'up' });
  assert.equal(promoted.decision, 'promote');
  const snap = gate.snapshot();
  assert.equal(snap.champion, 0.75, 'a detached publish must still move the champion');
  assert.equal(snap.log.length, 1, 'a detached publish must produce exactly one decision');
  assert.equal(snap.decisions.length, 1);
});

test('publishing rethrows real commit failures without folding', () => {
  const gate = createGate(
    {},
    {
      appendPluginRecord() {
        throw new Error('session append cannot reenter while another append is being published');
      },
    }
  );
  gate.setChampion(0.5);
  assert.throws(
    () => gate.publishExperiment({ id: 'locked' }, { candidate: 1, axis: 'lr', direction: 'up' }),
    /reenter/
  );
  assert.equal(gate.snapshot().log.length, 0, 'a failed commit must not advance the log');
  assert.equal(gate.snapshot().champion, 0.5);
});

test('the observer folds foreign records once and ignores unsupported ones', async () => {
  const host = fakeHost();
  const provided = new Map();
  await apply({ ...host.ctx, provide: (key, value) => provided.set(key, value) }, { defaultNoiseBand: 0.01 });
  const service = provided.get('autoscientistsEvalGate');
  const session = { id: 'observed' };
  service.publishChampion(session, 1.0);
  for (const [name, listener] of host.listeners) {
    if (name !== 'session/event') continue;
    listener(session, { type: 'step/start', seq: 99, data: { turn: 0, step: 0 } });
    listener(session, { type: 'autoscientists/champion', seq: 100, data: { value: 5 }, ignorable: true });
    listener(session, {
      type: 'plugin:autoscientists-eval-gate/experiment',
      seq: 101,
      data: { candidate: 'nope', axis: 'lr', direction: 'up' },
      ignorable: true,
    });
    listener(session, { type: 'plugin:autoscientists-eval-gate/champion', seq: 102, data: { value: 2 }, ignorable: false });
    const foreign = {
      type: 'plugin:autoscientists-eval-gate/experiment',
      seq: 103,
      data: { candidate: 1.5, axis: 'foreign', direction: 'up' },
      ignorable: true,
    };
    listener(session, foreign);
    listener(session, foreign);
  }
  const after = service.snapshot();
  assert.equal(after.champion, 1.5, 'only the valid ignorable experiment record may move the incumbent');
  assert.equal(after.log.length, 1, 'the foreign record is folded once and malformed records are ignored');
  assert.equal(after.log[0].axis, 'foreign');
});

test('pooledNoise computes pooled within-pair sd', () => {
  // pairs (1,3),(2,4): diffs -2,-2 => sum 8, /(2*2)=2 => sqrt(2)
  const s = pooledNoise([[1, 3], [2, 4]]);
  assert.ok(Math.abs(s - Math.sqrt(2)) < 1e-12);
});

test('pooledNoise rejects bad input', () => {
  assert.throws(() => pooledNoise('x'), TypeError);
  assert.throws(() => pooledNoise([[1]]), TypeError);
  assert.throws(() => pooledNoise([[1, 'a']]), TypeError);
});

test('evaluatePromotion promotes above band', () => {
  const r = evaluatePromotion({ champion: 0.5, candidate: 0.6, sigma: 0.01 });
  assert.equal(r.decision, 'promote');
  assert.ok(Math.abs(r.delta - 0.1) < 1e-12);
});

test('evaluatePromotion asks confirm inside band', () => {
  const r = evaluatePromotion({ champion: 0.5, candidate: 0.51, sigma: 0.01 });
  assert.equal(r.decision, 'confirm');
});

test('evaluatePromotion discards non-improvement', () => {
  const r = evaluatePromotion({ champion: 0.5, candidate: 0.5, sigma: 0.01 });
  assert.equal(r.decision, 'discard');
  const r2 = evaluatePromotion({ champion: 0.5, candidate: 0.4, sigma: 0.01 });
  assert.equal(r2.decision, 'discard');
});

test('evaluatePromotion uses default band when sigma null', () => {
  const r = evaluatePromotion({ champion: 0, candidate: 0.005 });
  assert.equal(r.decision, 'confirm');
});

test('evaluatePromotion rejects non-finite', () => {
  assert.throws(() => evaluatePromotion({ champion: NaN, candidate: 1 }), TypeError);
  assert.throws(() => evaluatePromotion({ champion: 0, candidate: Infinity }), TypeError);
});

test('resolveConfirmation requires both improve', () => {
  assert.equal(resolveConfirmation({ champion: 0.5, first: 0.51, second: 0.52 }).promoted, true);
  assert.equal(resolveConfirmation({ champion: 0.5, first: 0.51, second: 0.49 }).promoted, false);
  assert.equal(resolveConfirmation({ champion: 0.5, first: 0.51, second: 0.49 }).nearMiss, true);
});

test('rankDirections marks cold and below-noise', () => {
  const entries = [
    { axis: 'lr', direction: 'up', delta: 0.05 },
    { axis: 'lr', direction: 'up', delta: 0.03 },
    { axis: 'lr', direction: 'up', delta: 0.04 },
    { axis: 'depth', direction: 'down', delta: 0.001 },
  ];
  const ranked = rankDirections(entries, { sigma: 0.01 });
  const lr = ranked.find((r) => r.axis === 'lr');
  const depth = ranked.find((r) => r.axis === 'depth');
  assert.equal(lr.cold, false);
  assert.equal(lr.belowNoise, false);
  assert.equal(depth.cold, true);
  assert.equal(depth.belowNoise, true);
  // A warm above-noise direction keeps exactly its mean effect and must outrank a single
  // cold below-noise direction, otherwise exploration would starve exploitation.
  assert.ok(Math.abs(lr.score - lr.meanEffect) < 1e-12);
  assert.ok(depth.score > depth.meanEffect);
  assert.ok(depth.score < lr.meanEffect);
  assert.ok(ranked[0].axis === 'lr');
});

test('rankDirections expresses the cold bonus in noise units', () => {
  const sigma = 0.02;
  const ranked = rankDirections(
    [
      { axis: 'cold', direction: 'up', delta: 0.05 },
      { axis: 'warm', direction: 'up', delta: 0.05 },
      { axis: 'warm', direction: 'up', delta: 0.05 },
      { axis: 'warm', direction: 'up', delta: 0.05 },
    ],
    { sigma }
  );
  const cold = ranked.find((r) => r.axis === 'cold');
  const warm = ranked.find((r) => r.axis === 'warm');
  assert.equal(cold.cold, true);
  assert.equal(warm.cold, false);
  assert.ok(Math.abs(cold.meanEffect - warm.meanEffect) < 1e-12);
  assert.ok(Math.abs(cold.score - (cold.meanEffect + 2 * sigma)) < 1e-12);
  assert.ok(Math.abs(warm.score - warm.meanEffect) < 1e-12);
  assert.equal(ranked[0].axis, 'cold');
});

test('rankDirections deprioritises warm below-noise directions', () => {
  const ranked = rankDirections(
    [
      { axis: 'flat', direction: 'down', delta: 0.001 },
      { axis: 'flat', direction: 'down', delta: -0.001 },
      { axis: 'flat', direction: 'down', delta: 0.001 },
    ],
    { sigma: 0.01 }
  );
  const flat = ranked[0];
  assert.equal(flat.cold, false);
  assert.equal(flat.belowNoise, true);
  assert.ok(flat.score < flat.meanEffect);
  assert.ok(Math.abs(flat.score - flat.meanEffect * 0.5) < 1e-12);
});

test('rankDirections uses the default band before calibration', () => {
  const ranked = rankDirections(
    [
      { axis: 'a', direction: 'up', delta: 0.001 },
      { axis: 'a', direction: 'up', delta: 0.001 },
      { axis: 'a', direction: 'up', delta: 0.001 },
    ],
    {}
  );
  assert.equal(ranked[0].belowNoise, true);
  assert.ok(ranked[0].score < ranked[0].meanEffect);
});

test('rankDirections rejects malformed entries', () => {
  assert.throws(() => rankDirections([{ axis: 1, direction: 'x', delta: 0 }]), TypeError);
  assert.throws(() => rankDirections([{ axis: 'a', direction: 'b', delta: 'x' }]), TypeError);
  assert.throws(() => rankDirections([{ axis: 'a', direction: 'b', delta: 0 }], { sigma: -1 }), RangeError);
});

test('gate locks sigma after five pairs', () => {
  const g = createGate({ defaultNoiseBand: 0.01 });
  g.setChampion(1.0);
  // three pairs to estimate
  g.recordPair(1.0, 1.02);
  g.recordPair(1.0, 0.98);
  g.recordPair(1.0, 1.01);
  assert.ok(g.snapshot().sigma != null);
  assert.equal(g.snapshot().locked, false);
  g.recordPair(1.0, 1.03);
  g.recordPair(1.0, 0.97);
  assert.equal(g.snapshot().locked, true);
  const locked = g.snapshot().sigma;
  g.recordPair(1.0, 2.0);
  assert.equal(g.snapshot().sigma, locked);
});

test('gate confirm path promotes when both improve', () => {
  const g = createGate({ defaultNoiseBand: 0.01 });
  g.setChampion(1.0);
  const r = g.submit({ candidate: 1.005, axis: 'a', direction: 'b', confirmValue: 1.006 });
  assert.equal(r.decision, 'promote');
  assert.equal(g.snapshot().champion, 1.005);
});

test('gate confirm path records near-miss', () => {
  const g = createGate({ defaultNoiseBand: 0.01 });
  g.setChampion(1.0);
  const r = g.submit({ candidate: 1.005, axis: 'a', direction: 'b', confirmValue: 0.999 });
  assert.equal(r.decision, 'discard');
  assert.equal(r.nearMiss, true);
  assert.equal(g.snapshot().nearMisses.length, 1);
  assert.equal(g.snapshot().nearMisses[0].candidate, 1.005);
  assert.equal(g.snapshot().nearMisses[0].second, 0.999);
  assert.equal(g.snapshot().pairs, 1, 'a failed confirmation still records its duplicate-seed pair');
});

test('gate pending when no confirm value', () => {
  const g = createGate({ defaultNoiseBand: 0.01 });
  g.setChampion(1.0);
  const r = g.submit({ candidate: 1.005, axis: 'a', direction: 'b' });
  assert.equal(r.pending, true);
  assert.equal(g.snapshot().champion, 1.0);
  assert.equal(g.snapshot().log.length, 0);
  assert.equal(g.snapshot().decisions.length, 1);
  assert.equal(g.snapshot().decisions[0].pending, true);
});

test('gate rejects submit before champion', () => {
  const g = createGate();
  assert.throws(() => g.submit({ candidate: 1 }), Error);
});

// Host behaviour: the probe imports this module and calls runtimeCheck with the real DSH
// context of a freshly installed Profile. The service declared by the plugin must already
// exist, so it is read through ctx.reflect instead of applying the plugin a second time.
// Records are driven through the declared publishers, never through bespoke required events.
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'real DSH host context required');
  assert.equal(typeof ctx.reflect?.get, 'function', 'host reflection required');
  assert.equal(typeof ctx.sessions?.create, 'function', 'sessions service required');
  assert.equal(typeof ctx.sessionQuery?.readSession, 'function', 'host session reader required');
  const service = ctx.reflect.get('autoscientistsEvalGate');
  assert.ok(service, "the installed plugin must provide 'autoscientistsEvalGate'");
  for (const method of [
    'setChampion',
    'submit',
    'snapshot',
    'rankedDirections',
    'recordPair',
    'publishChampion',
    'publishExperiment',
  ]) {
    assert.equal(typeof service[method], 'function', `autoscientistsEvalGate.${method} must be callable`);
  }

  const created = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const session = created && typeof created.then === 'function' ? await created : created;
  assert.ok(session && typeof session.snapshotEvents === 'function', 'the host must create a real Session');
  assert.equal(session.header.cwd, process.cwd(), 'the Session must carry the real working directory');
  const records = () =>
    (session.snapshotEvents() || []).filter(
      (event) => event && typeof event.type === 'string' && event.type.startsWith('plugin:')
    );
  const logBase = service.snapshot().log.length;

  service.publishChampion(session, 1.0);
  assert.equal(service.snapshot().champion, 1.0, 'a published champion record must set the incumbent');
  let committed = records();
  assert.equal(committed.length, 1, 'publishChampion must commit exactly one plugin record');
  assert.equal(committed[0].type, 'plugin:autoscientists-eval-gate/champion');
  assert.equal(committed[0].ignorable, true, 'the champion record must be an ignorable extension record');
  assert.equal(committed[0].data.value, 1.0, 'the champion record must carry the value for replay');

  // Above-band improvement through the supported publish path.
  service.publishExperiment(session, { candidate: 1.5, axis: 'lr', direction: 'up' });
  let snap = service.snapshot();
  assert.equal(snap.champion, 1.5, 'champion promoted via a published record');
  assert.equal(snap.log.length, logBase + 1, 'the published record must be folded exactly once');
  assert.equal(snap.log.at(-1).decision, 'promote');
  assert.equal(snap.log.at(-1).axis, 'lr');
  assert.equal(snap.log.at(-1).direction, 'up');
  assert.ok(Math.abs(snap.log.at(-1).delta - 0.5) < 1e-12);
  committed = records();
  assert.equal(committed.length, 2, 'each publish must commit exactly one record');
  assert.equal(committed[1].type, 'plugin:autoscientists-eval-gate/experiment');
  assert.equal(committed[1].ignorable, true, 'the experiment record must be an ignorable extension record');
  assert.deepEqual(committed[1].data, { candidate: 1.5, axis: 'lr', direction: 'up' });

  // Unrelated native host events must not create decisions.
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  assert.equal(service.snapshot().log.length, snap.log.length, 'unrelated host events must not create decisions');

  // Equal score is a non-improvement, still logged once.
  service.publishExperiment(session, { candidate: 1.5, axis: 'lr', direction: 'up' });
  snap = service.snapshot();
  assert.equal(snap.log.at(-1).decision, 'discard');
  assert.equal(snap.champion, 1.5);
  assert.equal(snap.log.length, logBase + 2);

  // Within-band improvement with a second seed promotes and records its duplicate-seed pair.
  const pairsBefore = snap.pairs;
  service.publishExperiment(session, { candidate: 1.505, confirmValue: 1.51, axis: 'lr', direction: 'up' });
  snap = service.snapshot();
  assert.equal(snap.champion, 1.505, 'both seeds beating the champion must promote');
  assert.equal(snap.log.at(-1).decision, 'promote');
  assert.equal(snap.pairs, pairsBefore + 1, 'the confirmation records its duplicate-seed pair');
  assert.equal(records().at(-1).data.confirmValue, 1.51, 'the confirming seed must persist for replay');

  // Malformed publishes must not commit a record or create a decision.
  const guarded = service.snapshot();
  const committedBeforeMalformed = records().length;
  for (const bad of [{ candidate: 'not-a-number', axis: 'lr', direction: 'up' }, {}, { candidate: 1.6 }]) {
    try {
      service.publishExperiment(session, bad);
    } catch (error) {
      assert.ok(error instanceof Error, 'a malformed publish may only fail with a real error');
    }
  }
  assert.equal(records().length, committedBeforeMalformed, 'malformed publishes must not commit records');
  assert.equal(service.snapshot().log.length, guarded.log.length, 'malformed publishes must not create decisions');
  assert.equal(service.snapshot().champion, guarded.champion, 'malformed publishes must not change the champion');

  // A confirmation request without a second seed stays pending and out of the log.
  service.setChampion(2.0);
  const pending = service.publishExperiment(session, { candidate: 2.005, axis: 'lr', direction: 'down' });
  assert.equal(pending.decision, 'confirm');
  assert.equal(pending.pending, true);
  assert.equal(service.snapshot().champion, 2.0);
  assert.equal(service.snapshot().log.length, guarded.log.length);

  // Non-improvement through the service API.
  service.publishExperiment(session, { candidate: 1.5, axis: 'lr', direction: 'down' });
  snap = service.snapshot();
  assert.equal(snap.log.at(-1).decision, 'discard');
  assert.equal(snap.champion, 2.0);

  // The stored Session must stay readable with the extension records inside it.
  const stored = await ctx.sessionQuery.readSession(session.id);
  assert.ok(stored && stored.session && stored.session.id === session.id, 'readSession must read back the same real Session');
  assert.ok(Array.isArray(stored.events) && stored.events.length > 0, 'the replayed log must contain the committed events');
  const storedRecords = (stored.events || []).filter(
    (event) => event && typeof event.type === 'string' && event.type.startsWith('plugin:')
  );
  assert.equal(storedRecords.length, records().length, 'every committed record must survive the store round-trip');
  assert.ok(storedRecords.every((event) => event.ignorable === true), 'every extension record must be ignorable');
  assert.ok(
    storedRecords.every(
      (event) =>
        event.type === 'plugin:autoscientists-eval-gate/champion' ||
        event.type === 'plugin:autoscientists-eval-gate/experiment'
    ),
    'the replayed records must stay inside the declared namespace'
  );
  assert.ok(
    storedRecords.some((event) => event.type === 'plugin:autoscientists-eval-gate/champion' && event.data.value === 1.0),
    'the replayed champion record must carry its value'
  );
  for (let index = 1; index < storedRecords.length; index += 1) {
    assert.ok(storedRecords[index].seq > storedRecords[index - 1].seq, 'replayed records must keep their log order');
  }
  assert.ok(
    stored.events.every((event) => !String(event.type).startsWith('autoscientists/')),
    'the log must not carry bespoke required experiment event types'
  );

  // Analyst queue: recomputed from the real experiment log.
  const ranked = service.rankedDirections();
  assert.ok(Array.isArray(ranked) && ranked.length >= 1);
  const up = ranked.find((entry) => entry.axis === 'lr' && entry.direction === 'up');
  assert.ok(up, 'the logged direction must be ranked');
  assert.ok(up.samples >= 3, 'the queue counts every decided experiment');
  assert.equal(up.cold, false, 'three or more samples are warm');
  assert.equal(up.belowNoise, false);
  assert.ok(Math.abs(up.score - up.meanEffect) < 1e-12, 'warm above-noise score is its mean effect');
  const down = ranked.find((entry) => entry.axis === 'lr' && entry.direction === 'down');
  assert.ok(down, 'the rejected direction is still reported');
  assert.equal(down.cold, true);
  assert.equal(down.belowNoise, false);
  assert.ok(down.score > down.meanEffect, 'a cold direction receives an exploration bonus');
  for (let index = 1; index < ranked.length; index += 1) {
    assert.ok(ranked[index - 1].score >= ranked[index].score - 1e-12, 'the queue is sorted by descending score');
  }
}