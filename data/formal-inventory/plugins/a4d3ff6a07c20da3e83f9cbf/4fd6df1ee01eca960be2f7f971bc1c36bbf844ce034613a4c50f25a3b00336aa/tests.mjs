// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalize,
  contentHash,
  normalizeExecutionRecord,
  freezeArtifact,
  evaluateRegistration,
  createLedger,
  apply,
  name,
  inject,
} from './index.mjs';

const SERVICE = 'medrsi-experience-ledger-ledger';

test('canonicalize sorts keys deterministically', () => {
  assert.equal(canonicalize({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalize([1, 'x', null]), '[1,"x",null]');
});

test('canonicalize rejects non-finite numbers', () => {
  assert.throws(() => canonicalize({ a: NaN }), TypeError);
});

test('contentHash is stable and order-independent', () => {
  const h1 = contentHash({ a: 1, b: [2, 3] });
  const h2 = contentHash({ b: [2, 3], a: 1 });
  assert.equal(h1, h2);
  assert.equal(h1.length, 64);
});

test('normalizeExecutionRecord validates and hashes', () => {
  const rec = normalizeExecutionRecord({
    caseId: 'c1',
    toolCalls: [{ tool: 'seg', version: 'v1' }],
    measurements: [{ name: 'vCDR', value: 0.6, unit: 'ratio' }],
    evidenceSummaries: ['cup enlarged'],
    prediction: 'glaucoma',
  });
  assert.equal(rec.caseId, 'c1');
  assert.equal(rec.toolCalls.length, 1);
  assert.equal(rec.measurements[0].value, 0.6);
  assert.equal(rec.recordHash.length, 64);
});

test('normalizeExecutionRecord rejects missing caseId', () => {
  assert.throws(() => normalizeExecutionRecord({}), TypeError);
});

test('normalizeExecutionRecord rejects non-finite measurement', () => {
  assert.throws(
    () => normalizeExecutionRecord({ caseId: 'c', measurements: [{ name: 'x', value: Infinity }] }),
    TypeError,
  );
});

test('freezeArtifact produces immutable version hash', () => {
  const art = freezeArtifact({
    candidateId: 'T1',
    code: 'export function f(){}',
    callingDescription: 'compute vCDR',
    dependencies: [{ name: 'seg', version: 'v1' }],
  });
  assert.equal(art.versionHash.length, 64);
  assert.ok(Object.isFrozen(art));
  const art2 = freezeArtifact({
    candidateId: 'T1',
    code: 'export function f(){}',
    callingDescription: 'compute vCDR',
    dependencies: [{ name: 'seg', version: 'v1' }],
  });
  assert.equal(art.versionHash, art2.versionHash);
});

test('freezeArtifact rejects missing code', () => {
  assert.throws(() => freezeArtifact({ candidateId: 'T', callingDescription: 'x' }), TypeError);
});

test('evaluateRegistration pending when cohorts insufficient', () => {
  const r = evaluateRegistration([{ deltaP: 0.01, deltaC: 0 }], { requiredCohorts: 3 });
  assert.equal(r.decision, 'pending');
});

test('evaluateRegistration registers sustained gain with no cost increase', () => {
  const r = evaluateRegistration(
    [
      { deltaP: 0.012, deltaC: 0 },
      { deltaP: 0.006, deltaC: -0.1 },
      { deltaP: 0.009, deltaC: 0 },
    ],
    { delta: 0.005, requiredCohorts: 3 },
  );
  assert.equal(r.decision, 'register');
  assert.ok(r.meanDeltaP > 0.005);
});

test('evaluateRegistration discards when cost increases', () => {
  const r = evaluateRegistration(
    [
      { deltaP: 0.03, deltaC: 0.2 },
      { deltaP: 0.02, deltaC: 0.1 },
      { deltaP: 0.02, deltaC: 0.1 },
    ],
    { delta: 0.005, requiredCohorts: 3 },
  );
  assert.equal(r.decision, 'discard');
});

test('evaluateRegistration discards fading gain', () => {
  const r = evaluateRegistration(
    [
      { deltaP: 0.03, deltaC: 0 },
      { deltaP: -0.01, deltaC: 0 },
      { deltaP: -0.02, deltaC: 0 },
    ],
    { delta: 0.005, requiredCohorts: 3 },
  );
  assert.equal(r.decision, 'discard');
});

test('ledger tracks rounds, artifacts, registry and archive', () => {
  const ledger = createLedger();
  ledger.addRound({ round: 0, records: [{ caseId: 'a' }] });
  const art = ledger.addArtifact({ candidateId: 'T1', code: 'x', callingDescription: 'd' });
  ledger.recordTrial(art.versionHash, { deltaP: 0.01, deltaC: 0 });
  ledger.recordTrial(art.versionHash, { deltaP: 0.01, deltaC: 0 });
  ledger.recordTrial(art.versionHash, { deltaP: 0.01, deltaC: 0 });
  const d = ledger.decide(art.versionHash, { delta: 0.005, requiredCohorts: 3 });
  assert.equal(d.decision, 'register');
  const snap = ledger.snapshot();
  assert.equal(snap.registry.length, 1);
  assert.equal(snap.registry[0].predecessor, null);
  assert.match(ledger.renderText(), /stable registry entries: 1/);
});

test('ledger archives rejected candidate', () => {
  const ledger = createLedger();
  const art = ledger.addArtifact({ candidateId: 'T2', code: 'x', callingDescription: 'd' });
  ledger.recordTrial(art.versionHash, { deltaP: 0.06, deltaC: 0 });
  ledger.recordTrial(art.versionHash, { deltaP: -0.02, deltaC: 0 });
  ledger.recordTrial(art.versionHash, { deltaP: -0.03, deltaC: 0 });
  const d = ledger.decide(art.versionHash, { delta: 0.005, requiredCohorts: 3 });
  assert.equal(d.decision, 'discard');
  assert.equal(ledger.snapshot().archived, 1);
});

test('ledger rejects duplicate artifact', () => {
  const ledger = createLedger();
  ledger.addArtifact({ candidateId: 'T', code: 'x', callingDescription: 'd' });
  assert.throws(() => ledger.addArtifact({ candidateId: 'T', code: 'x', callingDescription: 'd' }), Error);
});

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.deepEqual(inject, ['systemPrompt']);
});

// The host profile mounts this plugin before running tests; apply() must not register a
// second prompt context (with the same name) for that host.
test('apply is idempotent per host root and isolated between hosts', () => {
  const hosts = new Map();
  const makeCtx = (root) => {
    if (!hosts.has(root)) hosts.set(root, { registered: [], provided: null });
    const state = hosts.get(root);
    return {
      root,
      systemPrompt: {
        context(section) {
          if (state.registered.some((s) => s.name === section.name)) {
            throw new Error(`prompt context "${section.name}" is already registered`);
          }
          state.registered.push(section);
        },
      },
      reflect: { get: (key) => (key === SERVICE ? state.provided : undefined) },
      provide(key, value) {
        assert.equal(key, SERVICE);
        state.provided = value;
      },
    };
  };

  const host = {};
  const first = apply(makeCtx(host), { order: 40 });
  const second = apply(makeCtx(host), { order: 41 });
  assert.equal(second, first, 're-apply on the same host must reuse the mounted ledger');
  assert.equal(hosts.get(host).registered.length, 1, 'only one prompt context may be registered per host');
  assert.equal(hosts.get(host).registered[0].name, SERVICE);
  assert.equal(typeof hosts.get(host).registered[0].text, 'function');
  assert.equal(hosts.get(host).provided, first);

  const otherHost = {};
  const other = apply(makeCtx(otherHost), {});
  assert.notEqual(other, first, 'different hosts must not share ledger state');
  assert.equal(hosts.get(otherHost).registered.length, 1);
  assert.equal(hosts.get(host).registered.length, 1);
});

// Self-check runs inside the probe profile where this plugin is already mounted. It must
// reuse the host-provided service (the same instance the model-visible prompt renders from)
// instead of calling apply() and registering a duplicate context.
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.systemPrompt, 'ctx.systemPrompt required');
  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get required');
  const ledger = ctx.reflect.get(SERVICE);
  assert.ok(ledger, `mounted ledger service ${SERVICE} must be visible on the host context`);
  for (const fn of ['addRound', 'addArtifact', 'recordTrial', 'decide', 'snapshot', 'renderText']) {
    assert.equal(typeof ledger[fn], 'function', `ledger must expose ${fn}`);
  }

  const base = ledger.snapshot();
  assert.ok(Array.isArray(base.rounds));
  assert.ok(Array.isArray(base.registry));

  const round = ledger.addRound({
    round: base.rounds.length,
    records: [
      {
        caseId: 'runtime-case-1',
        toolCalls: [{ tool: 'seg', version: 'v1' }],
        measurements: [{ name: 'vCDR', value: 0.62, unit: 'ratio' }],
        evidenceSummaries: ['cup boundary uncertain'],
        prediction: 'suspect',
      },
    ],
  });
  assert.equal(round.records.length, 1);
  assert.equal(round.records[0].caseId, 'runtime-case-1');
  assert.equal(round.records[0].recordHash.length, 64);

  const art = ledger.addArtifact({
    candidateId: 'runtime-T1',
    code: 'export function f(){return 1}',
    callingDescription: 'runtime check candidate',
  });
  assert.ok(Object.isFrozen(art));
  ledger.recordTrial(art.versionHash, { deltaP: 0.01, deltaC: 0 });
  ledger.recordTrial(art.versionHash, { deltaP: 0.01, deltaC: 0 });
  ledger.recordTrial(art.versionHash, { deltaP: 0.01, deltaC: 0 });
  const decision = ledger.decide(art.versionHash, { delta: 0.005, requiredCohorts: 3 });
  assert.equal(decision.decision, 'register');
  assert.equal(ledger.snapshot().registry.length, base.registry.length + 1);
  assert.equal(
    ledger.snapshot().registry[base.registry.length].predecessor,
    base.registry.length > 0 ? base.registry[base.registry.length - 1].versionHash : null,
  );

  const assembled = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(assembled.contexts) ? assembled.contexts : [];
  const matches = contexts.filter((c) => c && c.name === SERVICE);
  assert.equal(matches.length, 1, 'exactly one ledger context must be assembled');
  assert.equal(typeof matches[0].text, 'string');
  const text = matches[0].text;
  assert.match(text, new RegExp(`rounds recorded: ${base.rounds.length + 1}`));
  assert.match(text, new RegExp(`frozen artifacts: ${base.artifacts + 1}`));
  assert.match(text, new RegExp(`stable registry entries: ${base.registry.length + 1}`));
  assert.match(text, new RegExp(`archived rejected candidates: ${base.archived}`));
  assert.ok(text.includes(art.versionHash.slice(0, 12)), 'registered version hash must be visible');

  // Rejection path: insufficient cohorts must not register or archive.
  const art2 = ledger.addArtifact({
    candidateId: 'runtime-T2',
    code: 'export function g(){return 2}',
    callingDescription: 'runtime check pending candidate',
  });
  const pending = ledger.decide(art2.versionHash, { delta: 0.005, requiredCohorts: 3 });
  assert.equal(pending.decision, 'pending');
  assert.equal(ledger.snapshot().registry.length, base.registry.length + 1);
  assert.equal(ledger.snapshot().archived, base.archived);

  // Invalid execution record must be rejected without changing ledger state.
  assert.throws(
    () => ledger.addRound({ round: 0, records: [{ caseId: 'bad', measurements: [{ name: 'x', value: Infinity }] }] }),
    TypeError,
  );
  assert.equal(ledger.snapshot().rounds.length, base.rounds.length + 1);

  // Missing input path must throw and leave the artifact store unchanged.
  const beforeBad = ledger.snapshot().artifacts;
  assert.throws(() => ledger.addArtifact({ candidateId: 'bad' }), TypeError);
  assert.equal(ledger.snapshot().artifacts, beforeBad);

  // Dynamic text: a later assemble reflects the new round without re-registering.
  const later = await ctx.systemPrompt.assemble({});
  const laterMatches = (Array.isArray(later.contexts) ? later.contexts : []).filter((c) => c && c.name === SERVICE);
  assert.equal(laterMatches.length, 1);
  assert.match(laterMatches[0].text, new RegExp(`frozen artifacts: ${base.artifacts + 2}`));
  assert.notEqual(laterMatches[0].text, text);
}