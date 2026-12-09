// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeGateResult,
  normalizeDiagnostic,
  validatePipeline,
  classifyRequest,
  hashArtifact,
  decideTransition,
  buildHaltReport,
  summarizeRun,
  renderStatusText,
  normalizeRouteEntry,
  DEFAULT_ROUTING,
  apply,
  name,
  inject,
  PROMPT_SECTION,
  SERVICE_KEY,
} from './index.mjs';

test('normalizeGateResult: boolean and object forms', () => {
  assert.deepEqual(normalizeGateResult(true), { ok: true, diagnostics: [] });
  assert.deepEqual(normalizeGateResult(false), { ok: false, diagnostics: [] });
  assert.deepEqual(normalizeGateResult({ ok: true }), { ok: true, diagnostics: [] });
  assert.deepEqual(normalizeGateResult({ pass: false }), { ok: false, diagnostics: [] });
  assert.deepEqual(normalizeGateResult({ status: 'pass' }), { ok: true, diagnostics: [] });
  assert.deepEqual(normalizeGateResult({ status: 'fail' }), { ok: false, diagnostics: [] });
  assert.deepEqual(normalizeGateResult(undefined), { ok: true, diagnostics: [] });
});

test('normalizeGateResult: rejects malformed shapes', () => {
  assert.throws(() => normalizeGateResult(42), TypeError);
  assert.throws(() => normalizeGateResult('pass'), TypeError);
  assert.throws(() => normalizeGateResult({}), TypeError);
});

test('normalizeDiagnostic: requires a code', () => {
  assert.deepEqual(normalizeDiagnostic('boom'), { code: 'UNSPECIFIED', message: 'boom' });
  assert.deepEqual(normalizeDiagnostic({ code: 'X', message: 'm' }), { code: 'X', message: 'm' });
  assert.deepEqual(normalizeDiagnostic({ code: 'X', message: 'm', location: 'a.txt' }), { code: 'X', message: 'm', location: 'a.txt' });
  assert.throws(() => normalizeDiagnostic({ message: 'no code' }), TypeError);
  assert.throws(() => normalizeDiagnostic({ code: '' }), TypeError);
  assert.throws(() => normalizeDiagnostic(''), TypeError);
  assert.throws(() => normalizeDiagnostic(7), TypeError);
});

test('validatePipeline: accepts a well-formed pipeline', () => {
  const p = [
    { name: 'draft', skill: { id: 'draft' }, gate: { id: 'g1' } },
    { name: 'check', skill: { id: 'check' } },
  ];
  assert.deepEqual(validatePipeline(p), { ok: true, errors: [] });
});

test('validatePipeline: rejects empty, duplicate, and malformed stages', () => {
  assert.equal(validatePipeline([]).ok, false);
  assert.equal(validatePipeline('nope').ok, false);
  const dup = [
    { name: 'a', skill: { id: 's' } },
    { name: 'a', skill: { id: 's' } },
  ];
  const r = validatePipeline(dup);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => e.includes('duplicate')));
  const bad = [{ name: '', skill: {} }];
  const r2 = validatePipeline(bad);
  assert.equal(r2.ok, false);
  assert.ok(r2.errors.length >= 2);
});

test('classifyRequest: first keyword match wins, case-insensitive', () => {
  const routing = [
    { skillId: 'cite', keywords: ['citation', 'doi'] },
    { skillId: 'stats', keywords: ['p-value', 'regression'] },
  ];
  assert.equal(classifyRequest('Check the DOI list', routing), 'cite');
  assert.equal(classifyRequest('Run a REGRESSION', routing), 'stats');
  assert.equal(classifyRequest('nothing relevant', routing), null);
  assert.throws(() => classifyRequest(1, routing), TypeError);
  assert.throws(() => classifyRequest('x', 'nope'), TypeError);
});

test('hashArtifact: deterministic and input-sensitive', () => {
  const a = hashArtifact('hello');
  const b = hashArtifact('hello');
  const c = hashArtifact('hello!');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(a.length, 64);
  assert.throws(() => hashArtifact(123), TypeError);
});

test('decideTransition: halt on failure, advance on pass', () => {
  assert.equal(decideTransition(true), 'advance');
  assert.equal(decideTransition(false), 'halt');
  assert.equal(decideTransition({ ok: false, diagnostics: [{ code: 'E' }] }), 'halt');
});

test('buildHaltReport: carries re-runnable coordinates', () => {
  const r = buildHaltReport({
    stageName: 'draft',
    gateId: 'g1',
    artifactPath: 'draft.md',
    artifactHash: 'abc',
    diagnostics: [{ code: 'CROSS_SECTIONAL_PROGNOSTIC', message: 'prognostic claim' }],
  });
  assert.equal(r.status, 'halted');
  assert.equal(r.stage, 'draft');
  assert.equal(r.gate, 'g1');
  assert.equal(r.artifactHash, 'abc');
  assert.deepEqual(r.rerun, { gateId: 'g1', artifactPath: 'draft.md' });
  assert.equal(r.diagnostics[0].code, 'CROSS_SECTIONAL_PROGNOSTIC');
  assert.throws(() => buildHaltReport({ stageName: '', gateId: 'g' }), TypeError);
});

test('summarizeRun: reports halt point and advanced stages', () => {
  const ok = summarizeRun([
    { stage: 'a', status: 'advanced' },
    { stage: 'b', status: 'advanced' },
  ]);
  assert.deepEqual(ok, { status: 'completed', advanced: ['a', 'b'], haltedAt: null, stageCount: 2 });
  const halted = summarizeRun([
    { stage: 'a', status: 'advanced' },
    { stage: 'b', status: 'halted' },
    { stage: 'c', status: 'advanced' },
  ]);
  assert.equal(halted.status, 'halted');
  assert.equal(halted.haltedAt, 'b');
  assert.deepEqual(halted.advanced, ['a']);
  assert.throws(() => summarizeRun([{ stage: 'a', status: 'weird' }]), TypeError);
});

test('renderStatusText: halted report and completed run are distinguishable', () => {
  const halted = renderStatusText({
    summary: { status: 'halted', advanced: ['a'], haltedAt: 'b', stageCount: 2 },
    report: { gate: 'integrity', diagnostics: [{ code: 'FORBIDDEN_TOKEN' }] },
  });
  assert.ok(halted.includes('last run HALTED at stage "b"'));
  assert.ok(halted.includes('gate integrity'));
  assert.ok(halted.includes('FORBIDDEN_TOKEN'));
  assert.ok(halted.includes('Downstream stages were not executed.'));

  const done = renderStatusText({
    summary: { status: 'completed', advanced: ['a', 'b', 'c'], haltedAt: null, stageCount: 3 },
    report: null,
  });
  assert.ok(done.includes('last run completed 3 stage(s)'));
  assert.ok(!done.includes('last run HALTED'));

  assert.ok(renderStatusText(undefined).includes('no pipeline run yet'));
});

test('normalizeRouteEntry and DEFAULT_ROUTING: usable, non-empty defaults', () => {
  assert.ok(DEFAULT_ROUTING.length >= 3);
  for (const entry of DEFAULT_ROUTING) {
    const norm = normalizeRouteEntry({ skillId: entry.skillId, keywords: entry.keywords.slice() });
    assert.ok(norm);
    assert.equal(norm.skillId, entry.skillId);
  }
  assert.equal(normalizeRouteEntry({ skillId: '', keywords: ['x'] }), null);
  assert.equal(normalizeRouteEntry({ skillId: 'a', keywords: [] }), null);
  assert.equal(normalizeRouteEntry(null), null);
  assert.equal(classifyRequest('audit the doi list', DEFAULT_ROUTING), 'verify-refs');
  assert.equal(classifyRequest('nothing to do here', DEFAULT_ROUTING), null);
});

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('agents'));
  // systemPrompt is read in apply() to contribute the status section; without
  // this declaration the host refuses activation.
  assert.ok(inject.includes('systemPrompt'));
  assert.equal(PROMPT_SECTION, 'med-integrity-gate-orchestrator/status');
  assert.equal(SERVICE_KEY, 'medIntegrityGateOrchestrator');
  assert.equal(typeof apply, 'function');
});

// ---------------------------------------------------------------------------
// runtimeCheck: executed inside a real DSH Profile with the real ctx.
// Uses only the passed ctx; no mock ctx, no apply(fakeCtx).
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert) {
  const service = typeof ctx.reflect?.get === 'function'
    ? ctx.reflect.get(SERVICE_KEY)
    : ctx[SERVICE_KEY];
  assert.ok(service, 'orchestrator service must be provided on ctx');
  for (const method of ['runPipeline', 'runEndToEnd', 'runGate', 'route', 'registerSkill', 'registerGate', 'readArtifact', 'writeArtifact', 'getRouting', 'getRunLog']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be a function`);
  }

  async function expectReject(fn, pattern) {
    let threw = null;
    try {
      await fn();
    } catch (err) {
      threw = err;
    }
    assert.ok(threw, 'expected the call to reject');
    assert.ok(pattern.test(String(threw && threw.message)), `expected rejection matching ${pattern}, got: ${threw && threw.message}`);
  }

  // A skill that writes one real artifact per stage, and a gate that checks the
  // artifact bytes on disk for a citation reference and a forbidden marker.
  service.registerSkill('emit-stage-artifact', {
    async run(input, meta) {
      const base = String((input && input.text) || '');
      const stage = meta && meta.stage ? meta.stage : 'stage';
      const text = input && input.forbiddenAt === stage ? 'FORBIDDEN marker, no reference' : base;
      return { artifactPath: `${stage}.txt`, text, next: { ...(input || {}), text } };
    },
  });
  service.registerGate('integrity', {
    async check({ artifact, artifactPath }) {
      if (!artifact) {
        return { ok: false, diagnostics: [{ code: 'ARTIFACT_MISSING', message: 'artifact not materialized', location: artifactPath }] };
      }
      const diagnostics = [];
      if (artifact.text.includes('FORBIDDEN')) {
        diagnostics.push({ code: 'FORBIDDEN_TOKEN', message: 'forbidden token in artifact', location: artifactPath });
      }
      if (!/REF:\s*\S+/.test(artifact.text)) {
        diagnostics.push({ code: 'NO_REFERENCE', message: 'artifact carries no citation reference', location: artifactPath });
      }
      return { ok: diagnostics.length === 0, diagnostics };
    },
  });

  const passPipeline = [
    { name: 'stage-a', skill: { id: 'emit-stage-artifact' }, gate: { id: 'integrity' } },
    { name: 'stage-b', skill: { id: 'emit-stage-artifact' }, gate: { id: 'integrity' } },
    { name: 'stage-c', skill: { id: 'emit-stage-artifact' }, gate: { id: 'integrity' } },
  ];

  // 1) Passing chain: every gate passes, artifacts land on disk with real hashes.
  const passRun = await service.runPipeline(passPipeline, { text: 'REF: smith2020 claims' });
  assert.equal(passRun.summary.status, 'completed');
  assert.deepEqual(passRun.summary.advanced, ['stage-a', 'stage-b', 'stage-c']);
  assert.equal(passRun.report, null);
  const onDisk = await service.readArtifact('stage-b.txt');
  assert.equal(onDisk.text, 'REF: smith2020 claims');
  assert.equal(onDisk.hash, hashArtifact(onDisk.text));

  // 2) Halt at the first stage: no downstream skill runs, no downstream artifact exists.
  const failFirst = await service.runPipeline(passPipeline.slice(0, 2), { text: 'FORBIDDEN marker, no reference' });
  assert.equal(failFirst.summary.status, 'halted');
  assert.deepEqual(failFirst.summary.advanced, []);
  assert.equal(failFirst.summary.haltedAt, 'stage-a');
  assert.ok(failFirst.report);
  assert.equal(failFirst.report.stage, 'stage-a');
  assert.equal(failFirst.report.gate, 'integrity');
  assert.equal(failFirst.report.artifactPath, 'stage-a.txt');
  assert.equal(failFirst.report.artifactHash, hashArtifact('FORBIDDEN marker, no reference'));
  assert.deepEqual(failFirst.report.diagnostics.map(d => d.code), ['FORBIDDEN_TOKEN', 'NO_REFERENCE']);
  assert.deepEqual(failFirst.report.rerun, { gateId: 'integrity', artifactPath: 'stage-a.txt' });
  await expectReject(() => service.readArtifact('stage-b.txt'), /ENOENT|no such file/);

  // 3) Halt at a middle stage: earlier stage advanced, later stage never ran.
  const failSecond = await service.runPipeline(passPipeline, { text: 'REF: smith2020 claims', forbiddenAt: 'stage-b' });
  assert.equal(failSecond.summary.status, 'halted');
  assert.deepEqual(failSecond.summary.advanced, ['stage-a']);
  assert.equal(failSecond.summary.haltedAt, 'stage-b');
  assert.ok(failSecond.report.diagnostics.some(d => d.code === 'FORBIDDEN_TOKEN'));
  await expectReject(() => service.readArtifact('stage-c.txt'), /ENOENT|no such file/);

  // 4) The halt is re-runnable and localized: same gate, same artifact, same
  //    verdict; rewriting the artifact changes the verdict and the hash, which
  //    proves the gate re-reads disk instead of reusing a cached verdict.
  const recheck = await service.runGate('integrity', 'stage-b', 'stage-b.txt');
  assert.equal(recheck.ok, false);
  assert.equal(recheck.artifactHash, hashArtifact('FORBIDDEN marker, no reference'));
  const rewritten = await service.writeArtifact('stage-b.txt', 'REF: doe2019 claims');
  assert.notEqual(rewritten.hash, recheck.artifactHash);
  const cured = await service.runGate('integrity', 'stage-b', 'stage-b.txt');
  assert.equal(cured.ok, true);
  assert.deepEqual(cured.diagnostics, []);
  assert.equal(cured.artifactHash, rewritten.hash);

  // 5) Boundaries: missing artifact is a diagnostic, not a pass; an unregistered
  //    gate is an error; artifact paths cannot escape the artifact directory.
  const missing = await service.runGate('integrity', 'stage-a', 'never-written.txt');
  assert.equal(missing.ok, false);
  assert.equal(missing.artifactHash, null);
  assert.equal(missing.diagnostics[0].code, 'ARTIFACT_MISSING');
  await expectReject(() => service.runGate('not-registered', 'stage-a', 'stage-a.txt'), /gate not registered/);
  await expectReject(() => service.writeArtifact('../escape.txt', 'x'), /escapes artifact directory/);
  await expectReject(() => service.readArtifact('../escape.txt'), /escapes artifact directory/);

  // 6) Routing: a live, observable table; configured routes classify
  //    deterministically and unmatched requests return null instead of guessing.
  assert.ok(Array.isArray(service.routing), 'service.routing must be an array');
  assert.ok(service.routing.length > 0, 'service.routing must not be empty');
  const table = service.getRouting();
  assert.ok(table.length > 0);
  const probe = table[0];
  const hit = await service.route(`please handle: ${probe.keywords[0]}`);
  assert.equal(hit.routed, probe.skillId);
  const registered = service.registerRoute('local-probe-skill', ['zz-med-orchestrator-probe']);
  assert.equal(registered.skillId, 'local-probe-skill');
  assert.equal((await service.route('run ZZ-MED-ORCHESTRATOR-PROBE now')).routed, 'local-probe-skill');
  const unmatched = await service.route('unrelated request text');
  assert.equal(unmatched.routed, null);
  assert.ok(service.getRouting().some(e => e.skillId === 'local-probe-skill'));

  // 7) The last real run is materialized into the model-visible system prompt.
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'host systemPrompt must be available');
  const haltedAssembled = await ctx.systemPrompt.assemble({});
  const haltedSection = (haltedAssembled.sections || []).find(s => s.name === PROMPT_SECTION);
  assert.ok(haltedSection, 'status section must be present in assembled prompt');
  assert.equal(typeof haltedSection.text, 'string');
  assert.ok(haltedSection.text.includes('Integrity-gate orchestrator: last run HALTED'));
  assert.ok(haltedSection.text.includes('stage-b'));
  assert.ok(haltedSection.text.includes('FORBIDDEN_TOKEN'));
  assert.ok(haltedSection.text.includes('Downstream stages were not executed.'));

  const completed = await service.runPipeline([passPipeline[0]], { text: 'REF: smith2020 claims' });
  assert.equal(completed.summary.status, 'completed');
  const doneAssembled = await ctx.systemPrompt.assemble({});
  const doneSection = (doneAssembled.sections || []).find(s => s.name === PROMPT_SECTION);
  assert.ok(doneSection, 'status section must be present in assembled prompt');
  assert.ok(doneSection.text.includes('completed 1 stage(s)'));
  assert.ok(!doneSection.text.includes('last run HALTED'));

  // 8) Run log: every real run is recorded with its summary.
  const log = service.getRunLog();
  assert.ok(Array.isArray(log));
  assert.equal(log.length, 4, 'every run must be recorded in the run log');
  assert.deepEqual(log.map(e => e.summary.status), ['completed', 'halted', 'halted', 'completed']);
  assert.equal(log[log.length - 1].summary.status, 'completed');
}