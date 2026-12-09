// LOCKED: false
// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  composeSign,
  gradeProvenance,
  isShortcutPath,
  checkLevelJump,
  checkStructuralViability,
  checkPopulationScope,
  evaluateGates,
  scoreSceptic,
  assignVerdict,
  createCoordinator,
} from './index.mjs';

const SERVICE_NAME = 'circuitatlasStagedGatesService';
const STAGE_ORDER = ['circuit', 'molecular', 'modality', 'clinical'];
const SCOPE = ['cortical_interneuron', 'thalamic_relay'];

// A fully sourced, single-step, in-scope, sign-consistent stage output.
function stageOutput(overrides = {}) {
  return {
    evidence: [
      { id: 'PMID:15541708', sourceType: 'peer_reviewed' },
      { id: 'biorxiv:2026.01.01.1', sourceType: 'preprint' },
    ],
    path: [
      { from: 'disease', to: 'phenotype', relation: 'has_phenotype' },
      { from: 'phenotype', to: 'circuit', relation: 'substrate' },
      { from: 'circuit', to: 'cell_type', relation: 'composed_of' },
      { from: 'cell_type', to: 'molecular', relation: 'expresses' },
    ],
    levels: ['disease', 'phenotype', 'circuit', 'cell_type', 'molecular'],
    hypothesis: {
      mechanismTemplate: 'cell_autonomous_excitability',
      payloadClass: 'ion_conductance',
      population: 'cortical_interneuron',
    },
    correctiveDirection: -1,
    excitabilitySign: 1,
    circuitSign: -1,
    sceptic: { severity: 'high', score: 0.6 },
    ...overrides,
  };
}

test('exports name and inject', () => {
  assert.equal(name, 'circuitatlas-staged-gates');
  assert.deepEqual(inject, ['agents']);
});

test('composeSign multiplies three unit factors', () => {
  assert.equal(composeSign(1, 1, 1), 1);
  assert.equal(composeSign(-1, 1, 1), -1);
  assert.equal(composeSign(-1, -1, 1), 1);
  assert.equal(composeSign(-1, -1, -1), -1);
});

test('composeSign rejects non-unit factors', () => {
  assert.throws(() => composeSign(0, 1, 1), TypeError);
  assert.throws(() => composeSign(1, 2, 1), TypeError);
  assert.throws(() => composeSign(1, 1, 'x'), TypeError);
});

test('gradeProvenance ranks and admits', () => {
  const g = gradeProvenance([
    { id: 'PMID:1', sourceType: 'peer_reviewed' },
    { id: 'DOI:10.1/x', sourceType: 'canonical' },
    { id: 'bio:1', sourceType: 'preprint' },
    { id: 'lab:1', sourceType: 'in_house' },
    { id: '', sourceType: 'peer_reviewed' },
    { id: 'x', sourceType: 'unknown' },
  ]);
  assert.deepEqual(g.map((item) => item.rank), [3, 3, 2, 2, 3, 0]);
  assert.deepEqual(g.map((item) => item.admissible), [true, true, true, true, false, false]);
});

test('gradeProvenance rejects non-array', () => {
  assert.throws(() => gradeProvenance(null), TypeError);
});

test('isShortcutPath classifies single-edge direct associations and mid-chain shortcuts', () => {
  // The minimal direct disease->molecule path is one edge and must be flagged,
  // not rejected as malformed.
  assert.equal(isShortcutPath([{ from: 'disease', to: 'gene', relation: 'associated_with' }]), true);
  assert.equal(isShortcutPath([{ from: 'disease', to: 'protein', relation: 'encodes' }]), true);
  assert.equal(isShortcutPath([{ from: 'disease', to: 'disease_model', relation: 'has_model' }]), true);
  assert.equal(isShortcutPath([{ from: 'disease', to: 'phenotype', relation: 'has_phenotype' }]), false);
  assert.equal(isShortcutPath([
    { from: 'phenotype', to: 'circuit', relation: 'substrate' },
    { from: 'disease', to: 'gene', relation: 'associated_with' },
  ]), true);
  assert.equal(isShortcutPath([
    { from: 'disease', to: 'phenotype', relation: 'has_phenotype' },
    { from: 'phenotype', to: 'cell_type', relation: 'substrate' },
  ]), false);
});

test('isShortcutPath rejects malformed input', () => {
  assert.throws(() => isShortcutPath([]), TypeError);
  assert.throws(() => isShortcutPath(null), TypeError);
  assert.throws(() => isShortcutPath([null]), TypeError);
});

test('checkLevelJump accepts single-step advances', () => {
  assert.deepEqual(checkLevelJump(['disease', 'phenotype', 'circuit', 'cell_type', 'molecular']), { ok: true });
});

test('checkLevelJump rejects skipped and reversed levels', () => {
  const forward = checkLevelJump(['disease', 'circuit']);
  assert.equal(forward.ok, false);
  assert.equal(forward.jumpFrom, 'disease');
  assert.equal(forward.jumpTo, 'circuit');
  const reversed = checkLevelJump(['cell_type', 'phenotype']);
  assert.equal(reversed.ok, false);
  assert.equal(reversed.jumpFrom, 'cell_type');
  assert.equal(reversed.jumpTo, 'phenotype');
});

test('checkLevelJump rejects unknown and empty levels', () => {
  assert.throws(() => checkLevelJump(['disease', 'nonsense']), TypeError);
  assert.throws(() => checkLevelJump([]), TypeError);
});

test('checkStructuralViability accepts known template and payload', () => {
  const r = checkStructuralViability({ mechanismTemplate: 'cell_autonomous_excitability', payloadClass: 'ion_conductance' });
  assert.equal(r.ok, true);
  assert.equal(r.tier, 3);
});

test('checkStructuralViability rejects unknown template and payload', () => {
  assert.equal(checkStructuralViability({ mechanismTemplate: 'magic', payloadClass: 'gpcr' }).ok, false);
  assert.equal(checkStructuralViability({ mechanismTemplate: 'synaptic_structural', payloadClass: 'antibody' }).ok, false);
});

test('checkPopulationScope enforces exact campaign scope', () => {
  assert.equal(checkPopulationScope({ population: 'interneuron' }, ['interneuron']).ok, true);
  assert.equal(checkPopulationScope({ population: 'astrocyte' }, ['interneuron']).ok, false);
  assert.equal(checkPopulationScope({ population: ' interneuron' }, ['interneuron']).ok, false);
  assert.equal(checkPopulationScope({}, ['interneuron']).ok, false);
  assert.throws(() => checkPopulationScope({ population: 'interneuron' }, 'interneuron'), TypeError);
});

test('evaluateGates passes a fully specified stage output', () => {
  const r = evaluateGates(stageOutput(), SCOPE);
  assert.equal(r.passed, true, JSON.stringify(r.failures));
  assert.deepEqual(r.failures, []);
  assert.equal(r.gradedEvidence.length, 2);
  assert.equal(r.gradedEvidence.filter((item) => item.admissible).length, 2);
});

test('evaluateGates reports exactly one failure per gate family', () => {
  const r = evaluateGates({
    evidence: [{ id: '', sourceType: 'unknown' }],
    path: [{ from: 'disease', to: 'gene', relation: 'associated_with' }],
    levels: ['disease', 'molecular'],
    hypothesis: { mechanismTemplate: 'nope', payloadClass: 'nope', population: 'astrocyte' },
    correctiveDirection: 0,
    excitabilitySign: 1,
    circuitSign: 1,
  }, SCOPE);
  assert.equal(r.passed, false);
  assert.equal(r.failures.length, 6, r.failures.join(' ; '));
  for (const prefix of ['provenance:', 'shortcut:', 'level_jump:', 'structural:', 'population:', 'sign:']) {
    assert.equal(r.failures.filter((failure) => failure.startsWith(prefix)).length, 1, prefix);
  }
});

test('scoreSceptic never vetoes and rejects unknown severity', () => {
  const s = scoreSceptic({ severity: 'critical', score: 0.9 });
  assert.equal(s.veto, false);
  assert.equal(s.severity, 'critical');
  assert.throws(() => scoreSceptic({ severity: 'extreme' }), TypeError);
});

test('assignVerdict maps gate and sceptic to verdict', () => {
  assert.equal(assignVerdict({ passed: true, failures: [] }, { severity: 'low' }), 'SUPPORTED');
  assert.equal(assignVerdict({ passed: true, failures: [] }, { severity: 'critical' }), 'PLAUSIBLE');
  assert.equal(assignVerdict({ passed: false, failures: ['structural: x'] }, { severity: 'low' }), 'EXCLUDED');
  assert.equal(assignVerdict({ passed: false, failures: ['sign: x'] }, { severity: 'low' }), 'PLAUSIBLE');
});

function passOutput(population) {
  return {
    evidence: [{ id: 'PMID:1', sourceType: 'peer_reviewed' }],
    path: [{ from: 'disease', to: 'phenotype', relation: 'has_phenotype' }],
    levels: ['disease', 'phenotype', 'circuit'],
    hypothesis: { mechanismTemplate: 'cell_autonomous_excitability', payloadClass: 'ion_conductance', population },
    correctiveDirection: -1, excitabilitySign: 1, circuitSign: 1,
    sceptic: { severity: 'low', score: 0.1 },
  };
}

function allStageHandlers(population, calls) {
  const handlers = {};
  for (const stage of STAGE_ORDER) {
    handlers[stage] = async () => {
      calls.push(stage);
      return passOutput(population);
    };
  }
  return handlers;
}

test('coordinator runs stages in order and produces dossier', async () => {
  const calls = [];
  const coord = createCoordinator({
    campaignScope: ['interneuron'],
    maxRetries: 0,
    handlers: allStageHandlers('interneuron', calls),
  });
  const dossier = await coord.run('epilepsy brief');
  assert.deepEqual(calls, STAGE_ORDER);
  assert.equal(dossier.verdict, 'SUPPORTED');
  assert.equal(dossier.gateTrace.length, 4);
  assert.ok(dossier.evidence.length >= 4);
});

test('coordinator re-triggers on gate failure then excludes on identical repeat', async () => {
  let attempts = 0;
  const coord = createCoordinator({
    campaignScope: ['interneuron'],
    maxRetries: 2,
    handlers: {
      circuit: async () => {
        attempts += 1;
        return {
          evidence: [{ id: '', sourceType: 'unknown' }],
          path: [{ from: 'disease', to: 'gene', relation: 'associated_with' }],
          levels: ['disease', 'molecular'],
          hypothesis: { mechanismTemplate: 'nope', payloadClass: 'nope', population: 'astrocyte' },
          correctiveDirection: 0, excitabilitySign: 1, circuitSign: 1,
          sceptic: { severity: 'low', score: 0 },
        };
      },
    },
  });
  const dossier = await coord.run('brief');
  assert.equal(dossier.verdict, 'EXCLUDED');
  // The identical rejection is only recognised after one bounded re-trigger,
  // which is what records the forbidden repeat and withholds the campaign.
  assert.equal(attempts, 2);
  assert.equal(dossier.validationPackage.falsifiable, false);
  assert.ok(coord.getForbiddenRepeats().length >= 1);
});

test('coordinator withholds gate-failed distinct retries without admitting downstream', async () => {
  const downstream = [];
  let attempts = 0;
  const coord = createCoordinator({
    campaignScope: ['interneuron'],
    maxRetries: 1,
    handlers: {
      circuit: async () => {
        attempts += 1;
        // Two distinct failures: provenance first, then a level jump.
        return attempts === 1
          ? { ...passOutput('interneuron'), evidence: [{ id: '', sourceType: 'unknown' }] }
          : { ...passOutput('interneuron'), levels: ['disease', 'circuit'] };
      },
      molecular: async () => { downstream.push('molecular'); return passOutput('interneuron'); },
      modality: async () => { downstream.push('modality'); return passOutput('interneuron'); },
      clinical: async () => { downstream.push('clinical'); return passOutput('interneuron'); },
    },
  });
  const dossier = await coord.run('brief');
  assert.equal(attempts, 2);
  assert.deepEqual(downstream, [], 'a gate-failed output must not be admitted downstream');
  assert.equal(dossier.verdict, 'EXCLUDED');
  assert.equal(dossier.gateTrace[0].stage, 'circuit');
  assert.ok(dossier.gateTrace[0].failures.some((failure) => failure.startsWith('level_jump:')));
  assert.equal(dossier.validationPackage.falsifiable, false);
  assert.ok(coord.getEpisodic().every((record) => record.stage === 'circuit' && record.gate.passed === false));
});

test('coordinator rejects empty brief', async () => {
  const coord = createCoordinator({});
  await assert.rejects(() => coord.run(''), TypeError);
});

test('coordinator rejects missing handler', async () => {
  const coord = createCoordinator({ campaignScope: ['interneuron'] });
  await assert.rejects(() => coord.run('brief'), /no handler registered/);
});

test('campaign scope is a per-campaign input, not a widened default', async () => {
  // The same fully sourced hypothesis is out of scope when no campaign scope
  // was declared, so the population gate withholds it.
  const unscopedCalls = [];
  const unscoped = createCoordinator({
    maxRetries: 0,
    handlers: allStageHandlers('interneuron', unscopedCalls),
  });
  const withheld = await unscoped.run('brief');
  assert.equal(withheld.verdict, 'EXCLUDED');
  assert.deepEqual(
    withheld.gateTrace[0].failures.filter((failure) => failure.startsWith('population:')),
    ['population: population out of scope: interneuron'],
  );
  assert.deepEqual(unscopedCalls, ['circuit'], 'a stage failing the population gate must not be admitted downstream');

  // A per-campaign scope makes the same hypothesis in scope and the four
  // stages run in paper order. The coordinator default stays empty.
  const scopedCalls = [];
  const scoped = createCoordinator({
    maxRetries: 0,
    handlers: allStageHandlers('interneuron', scopedCalls),
  });
  const admitted = await scoped.run('brief', { campaignScope: ['interneuron'] });
  assert.deepEqual(scopedCalls, STAGE_ORDER);
  assert.equal(admitted.verdict, 'SUPPORTED');
  assert.deepEqual(admitted.gateTrace.map((trace) => trace.stage), STAGE_ORDER);
  assert.ok(admitted.evidence.length >= 4);
  assert.equal(admitted.validationPackage.falsifiable, true);

  // The per-campaign scope is not persisted as a new default.
  const stillUnscoped = await scoped.run('brief');
  assert.equal(stillUnscoped.verdict, 'EXCLUDED', 'a campaign scope applies to the campaign that declared it');
});

test('campaign scope input is validated', async () => {
  const coord = createCoordinator({ maxRetries: 0, handlers: allStageHandlers('interneuron', []) });
  await assert.rejects(() => coord.run('brief', null), TypeError);
  await assert.rejects(() => coord.run('brief', { campaignScope: 'interneuron' }), TypeError);
  await assert.rejects(() => coord.run('brief', { campaignScope: [42] }), TypeError);
});

test('forbidden repeats persist per gate family', async () => {
  let attempts = 0;
  const coord = createCoordinator({
    campaignScope: ['interneuron'],
    maxRetries: 1,
    handlers: {
      circuit: async () => {
        attempts += 1;
        return {
          ...passOutput('interneuron'),
          evidence: [{ id: '', sourceType: 'unknown' }],
          path: [{ from: 'disease', to: 'gene', relation: 'associated_with' }],
        };
      },
    },
  });
  const dossier = await coord.run('brief');
  assert.equal(dossier.verdict, 'EXCLUDED');
  assert.equal(attempts, 2, 'the identical rejection is retried once within the bounded budget');
  const repeats = coord.getForbiddenRepeats();
  assert.ok(repeats.some((key) => key.startsWith('circuit:provenance:')));
  assert.ok(repeats.some((key) => key.startsWith('circuit:shortcut:')));
});

test('apply registers prefixed service', () => {
  const provided = {};
  const ctx = {
    provide: (k, v) => { provided[k] = v; },
    effect: (fn) => { fn(); },
  };
  const svc = apply(ctx, { campaignScope: ['interneuron'] });
  assert.equal(provided.circuitatlasStagedGatesService, svc);
  assert.deepEqual(svc.stageOrder, STAGE_ORDER);
});

/** 行为：在真实宿主已安装的服务上验证确定性门、禁止捷径、暂扣不推进与逐 campaign scope。 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'host context must expose ctx.reflect.get');
  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc && typeof svc === 'object', 'apply() must register ' + SERVICE_NAME + ' as a real host service');
  for (const key of [
    'run', 'registerStage', 'getEpisodic', 'getForbiddenRepeats', 'evaluateGates', 'composeSign',
    'gradeProvenance', 'isShortcutPath', 'checkLevelJump', 'checkStructuralViability',
    'checkPopulationScope', 'scoreSceptic', 'assignVerdict',
  ]) {
    assert.equal(typeof svc[key], 'function', 'service must expose ' + key + '()');
  }
  assert.deepEqual(svc.stageOrder, STAGE_ORDER, 'the installed service must keep the paper stage order');

  // Positive deterministic gates on a fully sourced, single-step, in-scope output.
  const gate = svc.evaluateGates(stageOutput(), SCOPE);
  assert.equal(gate.passed, true, JSON.stringify(gate.failures));
  assert.deepEqual(gate.failures, []);
  assert.equal(gate.gradedEvidence.length, 2);
  assert.equal(gate.gradedEvidence.filter((item) => item.admissible).length, 2);

  // One negative case per gate family.
  const rejected = svc.evaluateGates({
    evidence: [{ id: '', sourceType: 'unknown' }],
    path: [{ from: 'disease', to: 'gene', relation: 'associated_with' }],
    levels: ['disease', 'molecular'],
    hypothesis: { mechanismTemplate: 'unlisted_template', payloadClass: 'unlisted_payload', population: 'astrocyte' },
    correctiveDirection: 0,
    excitabilitySign: 1,
    circuitSign: 1,
  }, SCOPE);
  assert.equal(rejected.passed, false);
  assert.equal(rejected.failures.length, 6, rejected.failures.join(' ; '));
  for (const prefix of ['provenance:', 'shortcut:', 'level_jump:', 'structural:', 'population:', 'sign:']) {
    assert.equal(rejected.failures.filter((failure) => failure.startsWith(prefix)).length, 1, prefix);
  }

  // A single direct disease->molecule edge is the minimal forbidden shortcut.
  assert.equal(svc.isShortcutPath([{ from: 'disease', to: 'gene', relation: 'associated_with' }]), true);
  assert.equal(svc.isShortcutPath([{ from: 'disease', to: 'protein', relation: 'encodes' }]), true);
  assert.equal(svc.isShortcutPath([{ from: 'disease', to: 'disease_model', relation: 'has_model' }]), true);
  assert.equal(svc.isShortcutPath([{ from: 'disease', to: 'phenotype', relation: 'has_phenotype' }]), false);

  // Level-jump completeness, including the reversed direction.
  assert.deepEqual(svc.checkLevelJump(['disease', 'phenotype', 'circuit', 'cell_type', 'molecular']), { ok: true });
  assert.deepEqual(svc.checkLevelJump(['disease', 'circuit']), { ok: false, jumpFrom: 'disease', jumpTo: 'circuit' });
  assert.deepEqual(svc.checkLevelJump(['cell_type', 'phenotype']), { ok: false, jumpFrom: 'cell_type', jumpTo: 'phenotype' });

  // Sceptic scores severity but never vetoes a gate-passing hypothesis.
  const critical = svc.scoreSceptic({ severity: 'critical', score: 0.93 });
  assert.equal(critical.veto, false);
  assert.equal(svc.assignVerdict({ passed: true, failures: [] }, critical), 'PLAUSIBLE');
  assert.equal(svc.assignVerdict({ passed: false, failures: ['structural: x'] }, { severity: 'low' }), 'EXCLUDED');
  assert.equal(svc.assignVerdict({ passed: false, failures: ['sign: x'] }, { severity: 'low' }), 'PLAUSIBLE');

  // Staged coordination on the real service: a circuit stage that cannot pass
  // its gates is re-triggered within the bounded budget, never admitted
  // downstream, and the campaign is withheld with an auditable dossier.
  const downstreamCalls = [];
  const uniquePopulation = 'runtime-' + globalThis.crypto.randomUUID();
  const starts = {
    episodic: svc.getEpisodic().length,
    repeats: svc.getForbiddenRepeats().length,
  };
  let circuitAttempts = 0;
  svc.registerStage('circuit', async () => {
    circuitAttempts += 1;
    return stageOutput({
      levels: ['disease', 'circuit'],
      hypothesis: {
        mechanismTemplate: 'cell_autonomous_excitability',
        payloadClass: 'ion_conductance',
        population: uniquePopulation,
      },
    });
  });
  for (const stage of ['molecular', 'modality', 'clinical']) {
    svc.registerStage(stage, async () => {
      downstreamCalls.push(stage);
      return stageOutput({ sceptic: { severity: 'low', score: 0.1 } });
    });
  }
  const dossier = await svc.run('Runtime repair check: cortical hyperexcitability campaign');
  assert.ok(circuitAttempts >= 2 && circuitAttempts <= 4, 'bounded re-trigger expected, attempts=' + circuitAttempts);
  assert.deepEqual(downstreamCalls, [], 'a gate-failed output may not reach later stages');
  assert.equal(dossier.verdict, 'EXCLUDED', 'a campaign that cannot pass the gates must be withheld');
  assert.equal(dossier.validationPackage.falsifiable, false);
  assert.ok(dossier.validationPackage.requiredChecks.length >= 1);
  assert.equal(dossier.gateTrace[0].stage, 'circuit');
  assert.ok(dossier.gateTrace[0].failures.some((failure) => failure.startsWith('level_jump:')));
  assert.ok(dossier.uncertainties.some((item) => item.stage === 'circuit' && item.severity === 'high'));
  const newRecords = svc.getEpisodic().slice(starts.episodic);
  assert.ok(newRecords.length >= 2);
  assert.ok(newRecords.every((record) => record.stage === 'circuit' && record.gate.passed === false));
  assert.ok(svc.getForbiddenRepeats().length > starts.repeats);

  // The installed Entry exposes no configuration, so a real campaign must be
  // able to declare its populations per run. With that scope the four stages
  // are admitted in paper order and a critical molecular sceptic downgrades
  // the dossier without vetoing it.
  const passingStageCalls = [];
  for (const stage of STAGE_ORDER) {
    svc.registerStage(stage, async () => {
      passingStageCalls.push(stage);
      return stageOutput({
        sceptic: stage === 'molecular'
          ? { severity: 'critical', score: 0.93 }
          : { severity: 'low', score: 0.1 },
      });
    });
  }
  const scopedDossier = await svc.run(
    'Runtime repaired scope check: Dravet syndrome staged campaign',
    { campaignScope: SCOPE },
  );
  assert.deepEqual(passingStageCalls, STAGE_ORDER, 'a per-campaign scope must admit all four stages in paper order');
  assert.equal(scopedDossier.verdict, 'PLAUSIBLE');
  assert.deepEqual(scopedDossier.gateTrace.map((trace) => trace.stage), STAGE_ORDER);
  assert.ok(scopedDossier.evidence.length >= 4);
  assert.ok(scopedDossier.uncertainties.some((item) => item.stage === 'molecular' && item.severity === 'critical'));
  assert.equal(scopedDossier.validationPackage.falsifiable, true);
}