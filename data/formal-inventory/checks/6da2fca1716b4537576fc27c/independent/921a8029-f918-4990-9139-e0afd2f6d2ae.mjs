// Independent acceptance for dsh-plugin:user/added/6da2fca1716b4537576fc27c
// (CircuitATLAS staged-gate orchestration extension, role: orchestration).
//
// Basis: full paper (Section 4 + Methods 7.6), the Entry capability statement,
// the old frozen check repair-51/.../independent.mjs, and the recorded failure
// (pending-check-context/6da2fca1716b4537576fc27c-wave62.json plus
// check-defect-evidence.json / frozen-probe.log).
//
// Correction carried by this revision: the old campaign-2 predicate required
// the four *uppercase reply markers* STAGE-CIRCUIT / STAGE-MOLECULAR /
// STAGE-MODALITY / STAGE-CLINICAL to be model-visible already in the clinical
// request (index 3). A native turn cannot contain the reply it produces, so
// that predicate was unsatisfiable for real DSH execution; the frozen probe
// indeed failed there. The corrected predicate distinguishes the lower-case
// stage prompts ("CIRCUITATLAS-STAGE clinical") from the upper-case assistant
// reply markers and checks that, at index 3, all four stage prompts are visible
// exactly once while only the three earlier stages' replies exist; the clinical
// reply marker must appear only from the final (index 4) request onward.
// No core behaviour, counter-example or bounded-retry expectation was removed.
//
// Integration uses the real runTask driver, the real native Agent and
// ctx.sessionQuery.readSession; deterministic model replies drive the four
// stage actors through real native turns. Nothing here fabricates user
// surface events, model requests or persisted session records.

import { randomUUID } from 'node:crypto';

const SERVICE_NAME = 'circuitatlasStagedGatesService';
const STAGE_ORDER = ['circuit', 'molecular', 'modality', 'clinical'];
const VERDICTS = ['SUPPORTED', 'PLAUSIBLE', 'EXCLUDED'];
const SCOPE = ['cortical_interneuron', 'thalamic_relay'];
const DOWNSTREAM = ['molecular', 'modality', 'clinical'];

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

function cleanOutput(overrides = {}) {
  return stageOutput({ sceptic: { severity: 'low', score: 0.1 }, ...overrides });
}

function requireService(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'host context must expose ctx.reflect.get');
  let service;
  try {
    service = ctx.reflect.get(SERVICE_NAME);
  } catch (error) {
    assert.ok(false, 'service lookup failed for ' + SERVICE_NAME + ': ' + String(error));
  }
  assert.ok(service && typeof service === 'object', 'apply() must register ' + SERVICE_NAME + ' as a real host service');
  return service;
}

function expectTypeError(assert, fn, label) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, label + ' must be rejected');
  assert.equal(caught.name, 'TypeError', label + ' must throw TypeError, got ' + String(caught && caught.name) + ': ' + String(caught && caught.message));
}

/** Text blocks of a UserMessage / AssistantMessage content field. */
function contentText(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts;
}

/** Real event content: user/message data is the message; assistant/message data.message is the message. */
function textOf(value) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  return contentText(value.content).join('\n');
}

/** Only the selected request's messages[].content text blocks; never recursive. */
function requestText(request) {
  const parts = [];
  for (const message of (request && request.messages) || []) {
    if (!message || typeof message !== 'object') continue;
    parts.push(...contentText(message.content));
  }
  return parts;
}

function countIn(texts, needle) {
  return texts.reduce((total, text) => total + text.split(needle).length - 1, 0);
}

function promptMarker(stage) {
  return 'CIRCUITATLAS-STAGE ' + stage;
}

function replyMarker(stage) {
  return 'STAGE-' + stage.toUpperCase();
}

/** 行为：真实宿主服务上逐项验证论文的确定性门、有界重试、禁止重复、无否决权审阅者与 dossier。 */
export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'orchestration', 'this entry is admitted for the orchestration role');
  const svc = requireService(ctx, assert);
  for (const key of [
    'run',
    'registerStage',
    'getEpisodic',
    'getForbiddenRepeats',
    'evaluateGates',
    'composeSign',
    'gradeProvenance',
    'isShortcutPath',
    'checkLevelJump',
    'checkStructuralViability',
    'checkPopulationScope',
    'scoreSceptic',
    'assignVerdict',
  ]) {
    assert.equal(typeof svc[key], 'function', 'service must expose ' + key + '()');
  }
  assert.ok(typeof svc.name === 'string' && svc.name.length > 0, 'service must expose a stable internal name; its registered key is proven by ctx.reflect.get');
  assert.deepEqual(svc.stageOrder, STAGE_ORDER, 'coordinator must run the paper stage order circuit -> molecular -> modality -> clinical');

  // ---- deterministic gate set: positive and negative cases ----
  const gate = svc.evaluateGates(stageOutput(), SCOPE);
  assert.equal(gate.passed, true, 'a sourced, in-scope, single-step, sign-consistent output must pass every gate: ' + JSON.stringify(gate.failures));
  assert.deepEqual(gate.failures, [], 'a passing output must carry no gate failures');
  assert.equal(gate.gradedEvidence.length, 2, 'both evidence items must be graded');
  assert.equal(gate.gradedEvidence.filter((item) => item.admissible).length, 2, 'peer-reviewed and preprint evidence with identifiers are both admissible');

  const rejected = svc.evaluateGates(
    {
      evidence: [{ id: '', sourceType: 'unknown' }],
      path: [{ from: 'disease', to: 'gene', relation: 'associated_with' }],
      levels: ['disease', 'molecular'],
      hypothesis: { mechanismTemplate: 'unlisted_template', payloadClass: 'unlisted_payload', population: 'astrocyte' },
      correctiveDirection: 0,
      excitabilitySign: 1,
      circuitSign: 1,
    },
    SCOPE,
  );
  assert.equal(rejected.passed, false, 'an unsourced, shortcut, level-jumping, out-of-scope, signless output must be rejected');
  assert.equal(rejected.failures.length, 6, 'exactly one failure per gate family; got: ' + rejected.failures.join(' ; '));
  for (const prefix of ['provenance:', 'shortcut:', 'level_jump:', 'structural:', 'population:', 'sign:']) {
    assert.equal(
      rejected.failures.filter((failure) => failure.startsWith(prefix)).length,
      1,
      'exactly one ' + prefix + ' failure expected; got: ' + rejected.failures.join(' ; '),
    );
  }

  // Provenance grading: fixed rank order, rank >= 2, identifier required.
  const graded = svc.gradeProvenance([
    { id: 'PMID:1', sourceType: 'peer_reviewed' },
    { id: 'DOI:10.1/x', sourceType: 'canonical' },
    { id: 'biorxiv:1', sourceType: 'preprint' },
    { id: 'lab:1', sourceType: 'in_house' },
    { id: '', sourceType: 'peer_reviewed' },
    { id: 'x', sourceType: 'unknown' },
    { id: 'y' },
  ]);
  assert.deepEqual(graded.map((item) => item.rank), [3, 3, 2, 2, 3, 0, 0], 'source-type ranking must be a fixed deterministic order');
  assert.deepEqual(graded.map((item) => item.admissible), [true, true, true, true, false, false, false], 'admissible requires rank >= 2 and a resolvable identifier');
  const noSource = svc.evaluateGates({ ...stageOutput(), evidence: [{ id: 'PMID:1', sourceType: 'blog' }] }, SCOPE);
  assert.equal(noSource.passed, false);
  assert.equal(noSource.failures.length, 1, 'unranked provenance must fail only the provenance gate; got: ' + noSource.failures.join(' ; '));
  assert.ok(noSource.failures[0].startsWith('provenance:'), 'unranked provenance must fail as a provenance gate: ' + noSource.failures[0]);

  // Shortcut exclusion: direct disease->molecule and disease-model mediated paths.
  assert.equal(svc.isShortcutPath([{ from: 'disease', to: 'gene', relation: 'associated_with' }]), true, 'direct disease->gene association is a forbidden shortcut');
  assert.equal(svc.isShortcutPath([{ from: 'disease', to: 'protein', relation: 'encodes' }]), true, 'direct disease->protein association is a forbidden shortcut');
  assert.equal(svc.isShortcutPath([{ from: 'disease', to: 'disease_model', relation: 'has_model' }]), true, 'a disease-model mediated association is also a forbidden shortcut');
  assert.equal(
    svc.isShortcutPath([
      { from: 'phenotype', to: 'circuit', relation: 'substrate' },
      { from: 'disease', to: 'gene', relation: 'associated_with' },
    ]),
    true,
    'a shortcut anywhere in the chain must be detected',
  );
  assert.equal(
    svc.isShortcutPath([
      { from: 'disease', to: 'phenotype', relation: 'has_phenotype' },
      { from: 'phenotype', to: 'cell_type', relation: 'substrate' },
      { from: 'cell_type', to: 'molecular', relation: 'expresses' },
    ]),
    false,
    'a phenotype-down chain must not be reported as a shortcut',
  );

  // Level-jump completeness: one level per step, both directions enforced.
  assert.deepEqual(svc.checkLevelJump(['disease', 'phenotype', 'circuit', 'cell_type', 'molecular']), { ok: true });
  assert.deepEqual(svc.checkLevelJump(['disease', 'circuit']), { ok: false, jumpFrom: 'disease', jumpTo: 'circuit' });
  assert.deepEqual(svc.checkLevelJump(['cell_type', 'phenotype']), { ok: false, jumpFrom: 'cell_type', jumpTo: 'phenotype' }, 'a downward level jump must also be rejected');
  expectTypeError(assert, () => svc.checkLevelJump(['disease', 'gene']), 'unknown biological level');
  expectTypeError(assert, () => svc.checkLevelJump([]), 'empty level chain');

  // Structural viability: mechanism template and deterministic payload tier.
  assert.equal(svc.checkStructuralViability({ mechanismTemplate: 'cell_autonomous_excitability', payloadClass: 'ion_conductance' }).tier, 3, 'ion conductance is the highest payload tier');
  assert.equal(svc.checkStructuralViability({ mechanismTemplate: 'transmitter_supply', payloadClass: 'transporter_enzyme' }).tier, 2);
  assert.equal(svc.checkStructuralViability({ mechanismTemplate: 'ectopic_receptor', payloadClass: 'gpcr' }).tier, 1);
  assert.equal(svc.checkStructuralViability({ mechanismTemplate: 'sodium_channel_blockade', payloadClass: 'gpcr' }).ok, false, 'a template outside the five mechanism templates is structurally excluded');
  assert.equal(svc.checkStructuralViability({ mechanismTemplate: 'synaptic_structural', payloadClass: 'antibody' }).ok, false, 'an unknown payload class is structurally excluded');

  // Population scope: exact declared campaign scope.
  assert.equal(svc.checkPopulationScope({ population: 'cortical_interneuron' }, SCOPE).ok, true);
  assert.equal(svc.checkPopulationScope({ population: 'astrocyte' }, SCOPE).ok, false);
  assert.equal(svc.checkPopulationScope({ population: ' cortical_interneuron' }, SCOPE).ok, false, 'population scope matching must be exact, not trimmed');
  assert.equal(svc.checkPopulationScope({}, SCOPE).ok, false, 'a hypothesis without a population must not pass scope');
  expectTypeError(assert, () => svc.checkPopulationScope({ population: 'cortical_interneuron' }, 'cortical_interneuron'), 'campaign scope must be an array');

  // Sign is first class: product of corrective direction, excitability sign and circuit sign.
  const signTable = [
    [1, 1, 1, 1],
    [1, 1, -1, -1],
    [-1, 1, 1, -1],
    [1, -1, 1, -1],
    [-1, -1, 1, 1],
    [-1, -1, -1, -1],
    [1, -1, -1, 1],
    [-1, 1, -1, 1],
  ];
  for (const [corrective, excitability, circuit, expected] of signTable) {
    assert.equal(svc.composeSign(corrective, excitability, circuit), expected, [corrective, excitability, circuit].join('*') + ' must compose to ' + expected);
  }
  expectTypeError(assert, () => svc.composeSign(0, 1, 1), 'zero sign factor');
  expectTypeError(assert, () => svc.composeSign(1, 2, 1), 'non-unit sign factor');
  const signFailure = svc.evaluateGates({ ...stageOutput(), correctiveDirection: 2 }, SCOPE);
  assert.equal(signFailure.passed, false);
  assert.equal(signFailure.failures.length, 1, 'a non-unit factor must fail only the sign gate; got: ' + signFailure.failures.join(' ; '));
  assert.ok(signFailure.failures[0].startsWith('sign:'), 'non-unit factor must fail as a sign gate: ' + signFailure.failures[0]);

  // Sceptic: assigns severity, never vetoes.
  const critical = svc.scoreSceptic({ severity: 'critical', score: 0.93 });
  assert.equal(critical.veto, false, 'the sceptic must never hold a veto');
  assert.equal(critical.severity, 'critical');
  assert.equal(critical.score, 0.93);
  expectTypeError(assert, () => svc.scoreSceptic({ severity: 'extreme' }), 'unknown sceptic severity');
  assert.equal(svc.assignVerdict({ passed: true, failures: [] }, critical), 'PLAUSIBLE', 'a critical sceptic may downgrade to PLAUSIBLE but must not exclude a gate-passing hypothesis');
  assert.equal(svc.assignVerdict({ passed: true, failures: [] }, { severity: 'low' }), 'SUPPORTED');
  assert.equal(svc.assignVerdict({ passed: false, failures: ['structural: unknown mechanism template'] }, { severity: 'low' }), 'EXCLUDED', 'only a structural failure may exclude a hypothesis');
  assert.equal(svc.assignVerdict({ passed: false, failures: ['sign: non-unit factor'] }, { severity: 'low' }), 'PLAUSIBLE', 'an evidence/feasibility gate failure must remain a rejectable PLAUSIBLE hypothesis, not a structural exclusion');

  // ---- staged coordination, re-trigger, forbidden repeats, dossier ----
  const brief = 'Epilepsy: reduce cortical hyperexcitability in interneurons';
  const distinctFailures = [
    () => stageOutput({ evidence: [{ id: '', sourceType: 'unknown' }] }),
    () => stageOutput({ path: [{ from: 'disease', to: 'gene', relation: 'associated_with' }] }),
    () => stageOutput({ levels: ['disease', 'circuit'] }),
    () => stageOutput({ hypothesis: { mechanismTemplate: 'cell_autonomous_excitability', payloadClass: 'ion_conductance', population: 'population-' + randomUUID() } }),
    () => stageOutput({ correctiveDirection: 2 }),
  ];
  let circuitAttempts = 0;
  const downstreamCalls = [];
  svc.registerStage('circuit', async () => {
    circuitAttempts += 1;
    return distinctFailures[Math.min(circuitAttempts - 1, distinctFailures.length - 1)]();
  });
  for (const stage of DOWNSTREAM) {
    svc.registerStage(stage, async () => {
      downstreamCalls.push(stage);
      return stageOutput({ sceptic: { severity: 'low', score: 0.1 } });
    });
  }
  const episodicStart = svc.getEpisodic().length;
  const repeatsStart = svc.getForbiddenRepeats().length;
  const dossier = await svc.run(brief);

  assert.ok(circuitAttempts >= 2, 'a stage whose output fails the gates must be re-triggered at least once, attempts=' + circuitAttempts);
  assert.ok(circuitAttempts <= 8, 're-triggering must be bounded, attempts=' + circuitAttempts);
  assert.deepEqual(downstreamCalls, [], 'a gate-failed stage output may not be admitted to a later stage; later stages ran: ' + downstreamCalls.join(','));

  assert.ok(VERDICTS.includes(dossier.verdict), 'dossier verdict must be one of ' + VERDICTS.join('/') + ', got ' + String(dossier.verdict));
  assert.equal(dossier.brief, brief, 'dossier must echo the campaign brief');
  assert.ok(typeof dossier.id === 'string' && dossier.id.length > 0, 'dossier must carry a stable identifier');
  assert.ok(Array.isArray(dossier.evidence), 'dossier must expose evidence');
  assert.ok(Array.isArray(dossier.assumptions), 'dossier must expose assumptions');
  assert.ok(Array.isArray(dossier.uncertainties), 'dossier must expose uncertainties');
  assert.ok(Array.isArray(dossier.gateTrace) && dossier.gateTrace.length >= 1, 'dossier must expose the gate trace');
  assert.equal(dossier.gateTrace[0].stage, 'circuit', 'the gate trace must start at the circuit stage');
  assert.ok(Array.isArray(dossier.gateTrace[0].failures) && dossier.gateTrace[0].failures.length >= 1, 'the gate trace must record why the stage was not admitted');
  assert.ok(
    dossier.uncertainties.some((item) => item && item.stage === 'circuit' && item.severity === 'high'),
    'the sceptic severity must surface in the dossier uncertainties without vetoing the stage',
  );
  assert.ok(dossier.validationPackage && typeof dossier.validationPackage.falsifiable === 'boolean', 'dossier must carry a falsifiable validation package');
  assert.ok(Array.isArray(dossier.validationPackage.requiredChecks) && dossier.validationPackage.requiredChecks.length >= 1, 'the validation package must name its checks');

  const newRecords = svc.getEpisodic().slice(episodicStart);
  assert.ok(newRecords.length >= 2, 'the episodic store must record every attempt, got ' + newRecords.length);
  assert.ok(
    newRecords.every((record) => record.stage === 'circuit' && record.gate && record.gate.passed === false),
    'a rejected stage must be recorded as a failed gate attempt, not admitted as passed',
  );
  assert.ok(svc.getForbiddenRepeats().length > repeatsStart, 'a gate rejection must persist as a forbidden repeat');

  // Identical failure on retry must be withheld: bounded retry, then EXCLUDED.
  const uniquePopulation = 'population-' + randomUUID();
  let repeatedAttempts = 0;
  svc.registerStage('circuit', async () => {
    repeatedAttempts += 1;
    return stageOutput({ hypothesis: { mechanismTemplate: 'cell_autonomous_excitability', payloadClass: 'ion_conductance', population: uniquePopulation } });
  });
  const dossier2 = await svc.run('Dravet syndrome: release serotonergic autoinhibition');
  assert.ok(repeatedAttempts >= 2, 'an identical gate failure must be re-triggered before it is withheld, attempts=' + repeatedAttempts);
  assert.ok(repeatedAttempts <= 4, 're-triggering must be bounded, attempts=' + repeatedAttempts);
  assert.ok(
    svc.getForbiddenRepeats().some((key) => key.startsWith('circuit:') && key.includes(uniquePopulation)),
    'the rejection signature must be stored as a forbidden repeat',
  );
  assert.equal(dossier2.verdict, 'EXCLUDED', 'an out-of-scope hypothesis that can never pass the population gate must be withheld');
  assert.equal(dossier2.validationPackage.falsifiable, false, 'an EXCLUDED dossier must not claim a falsifiable validation path');

  // Level-jump rejection persists across campaigns as its own forbidden repeat.
  svc.registerStage('circuit', async () => stageOutput({ levels: ['disease', 'circuit'] }));
  const dossier3 = await svc.run('Temporal lobe epilepsy: restore perisomatic inhibition');
  assert.equal(dossier3.verdict, 'EXCLUDED', 'a level-jumping circuit chain must withhold the campaign');
  assert.ok(dossier3.gateTrace[0].failures.some((failure) => failure.startsWith('level_jump:')), 'the third campaign must be withheld by the level-jump gate');
  assert.ok(svc.getForbiddenRepeats().some((key) => key.startsWith('circuit:level_jump:')), 'the level-jump rejection must persist as a forbidden repeat');
  assert.ok(svc.getForbiddenRepeats().some((key) => key.startsWith('circuit:provenance:')), 'the first campaign rejection must persist as a forbidden repeat');

  // Per-campaign population scope: a declared scope admits all four stages in
  // paper order, and is not persisted as a widened default for later campaigns.
  const scopedCalls = [];
  for (const stage of STAGE_ORDER) {
    svc.registerStage(stage, async () => {
      scopedCalls.push(stage);
      return cleanOutput();
    });
  }
  const scopedDossier = await svc.run(
    'Runtime scope check: Dravet syndrome staged campaign',
    { campaignScope: SCOPE },
  );
  assert.deepEqual(scopedCalls, STAGE_ORDER, 'a per-campaign scope must admit all four stages in paper order');
  assert.equal(scopedDossier.verdict, 'SUPPORTED', 'a gate-passing campaign with a low-severity sceptic must stay SUPPORTED');
  assert.deepEqual(scopedDossier.gateTrace.map((trace) => trace.stage), STAGE_ORDER, 'the dossier gate trace must cover all four admitted stages in order');
  assert.ok(scopedDossier.evidence.length >= 4, 'a four-stage admitted campaign must collect its graded evidence');
  assert.equal(scopedDossier.validationPackage.falsifiable, true, 'a non-EXCLUDED dossier must keep a falsifiable validation package');
  let afterScopeAttempts = 0;
  svc.registerStage('circuit', async () => {
    afterScopeAttempts += 1;
    return cleanOutput();
  });
  const stillUnscoped = await svc.run('Runtime scope leak check: Epilepsy campaign');
  assert.ok(afterScopeAttempts >= 1, 'the unscoped campaign must run its circuit stage');
  assert.equal(stillUnscoped.verdict, 'EXCLUDED', 'a per-campaign scope must not become the persisted default');
  assert.ok(stillUnscoped.gateTrace[0].failures.some((failure) => failure.startsWith('population:')), 'the unscoped campaign must be withheld by the population gate');
}

/** 真实集成：门状态驱动真实原生 Agent 的模型轮次；用原生 sessionQuery 重放实际会话。 */
export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'orchestration', 'this entry is admitted for the orchestration role');
  assert.equal(typeof runTask, 'function', 'integration phase must supply the real runTask driver');
  assert.equal(typeof ctx.on, 'function', 'host context must expose the session event subscription used to read real assistant replies');
  assert.equal(typeof ctx.sessionQuery?.readSession, 'function', 'host context must expose the native ctx.sessionQuery.readSession');
  const svc = requireService(ctx, assert);
  assert.deepEqual(svc.stageOrder, STAGE_ORDER, 'installed service must expose the four-stage order in a fresh profile');

  const stagePrompt = (stage, attempt, brief) => promptMarker(stage) + ' attempt=' + attempt + ' brief=' + brief;
  const reply = {
    deny: 'CIRCUIT-DENY-PROVENANCE-SHORTCUT',
    circuit: replyMarker('circuit') + '-OK',
    molecular: replyMarker('molecular') + '-SCEPTIC-CRITICAL',
    modality: replyMarker('modality') + '-OK',
    clinical: replyMarker('clinical') + '-OK',
  };
  const outputFromReply = (text) => {
    if (text.includes('DENY-PROVENANCE-SHORTCUT')) {
      return cleanOutput({
        evidence: [{ id: '', sourceType: 'unknown' }],
        path: [{ from: 'disease', to: 'gene', relation: 'associated_with' }],
      });
    }
    if (text.includes('SCEPTIC-CRITICAL')) return cleanOutput({ sceptic: { severity: 'critical', score: 0.93 } });
    if (text.includes('-OK')) return cleanOutput();
    throw new Error('unexpected deterministic stage reply: ' + text);
  };

  const state = { first: null, second: null, firstScheduling: [], secondScheduling: [] };

  // Campaign 1: the circuit actor answers through real DSH turns; the same
  // provenance+shortcut failure repeats, so the campaign must be withheld and
  // the downstream actors must never be scheduled.
  await runTask({
    prompt: 'Report the withheld campaign: its failing gates, the circuit attempts, and whether a falsifiable validation package remains.',
    responses: [
      reply.deny,
      reply.deny,
      'The campaign was withheld at circuit after repeated provenance and shortcut failures; no falsifiable validation package remains.',
    ],
    before: async (agent) => {
      const captured = [];
      ctx.on('session/event', (session, event) => {
        if (session && session.id === agent.id) captured.push(event);
      }, { global: true });
      const turn = async (text, label) => {
        const before = captured.filter((event) => event.type === 'assistant/message').length;
        agent.followup({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        });
        await agent.whenIdle();
        const replies = captured.filter((event) => event.type === 'assistant/message');
        assert.ok(replies.length > before, label + ' must produce a real assistant/message event');
        const answer = textOf(replies[replies.length - 1].data.message);
        assert.ok(answer.length > 0, label + ' must produce a non-empty real assistant reply');
        return answer;
      };

      const brief = 'Fragile X syndrome: reduce thalamocortical gain with AAV-delivered miRNA';
      let attempts = 0;
      const downstreamCalls = [];
      svc.registerStage('circuit', async () => {
        attempts += 1;
        state.firstScheduling.push({ stage: 'circuit', attempt: attempts });
        const answer = await turn(stagePrompt('circuit', attempts, brief), 'circuit attempt ' + attempts);
        return outputFromReply(answer);
      });
      for (const stage of DOWNSTREAM) {
        svc.registerStage(stage, async () => {
          downstreamCalls.push(stage);
          return cleanOutput();
        });
      }
      const dossier = await svc.run(brief, { campaignScope: SCOPE });
      assert.deepEqual(downstreamCalls, [], 'a circuit output failing deterministic gates must not reach later stages; later stages ran: ' + downstreamCalls.join(','));
      assert.equal(attempts, 2, 'the identical provenance+shortcut rejection must be retried exactly once within the bounded budget, attempts=' + attempts);
      assert.equal(dossier.verdict, 'EXCLUDED', 'a campaign whose circuit stage repeats provenance+shortcut failures must be withheld');
      assert.equal(dossier.validationPackage.falsifiable, false, 'a withheld dossier must not claim a falsifiable validation path');
      const trace = dossier.gateTrace[0];
      assert.equal(trace.stage, 'circuit', 'the dossier gate trace must start at the circuit stage');
      assert.ok(trace.failures.some((failure) => failure.startsWith('provenance:')), 'dossier gate trace must expose the provenance failure');
      assert.ok(trace.failures.some((failure) => failure.startsWith('shortcut:')), 'dossier gate trace must expose the shortcut exclusion');
      state.first = dossier;
    },
    after: async (agent, { requests, events }) => {
      assert.equal(requests.length, state.firstScheduling.length + 1, 'every scheduled circuit attempt must produce exactly one model request plus the final host turn');
      assert.equal(requests.length, 3, 'two real circuit attempts plus the final host prompt must issue exactly three model requests, got ' + requests.length);
      for (let index = 0; index < state.firstScheduling.length; index += 1) {
        const texts = requestText(requests[index]);
        assert.ok(texts.join('\n').includes(promptMarker('circuit')), 'request ' + index + ' must carry the circuit stage prompt');
        for (const stage of DOWNSTREAM) {
          assert.equal(countIn(texts, promptMarker(stage)), 0, 'no ' + stage + ' prompt may be issued before the circuit gate passes');
          assert.equal(countIn(texts, replyMarker(stage)), 0, 'no ' + stage + ' reply may exist before its stage is scheduled');
        }
      }
      const finalTexts = requestText(requests[requests.length - 1]);
      assert.ok(finalTexts.join('\n').includes('Report the withheld campaign'), 'the host prompt must be the final model-visible user turn');
      assert.equal(countIn(finalTexts, 'CIRCUITATLAS-STAGE circuit attempt=1'), 1, 'the first real circuit attempt must appear once in the selected request body');
      assert.equal(countIn(finalTexts, 'CIRCUITATLAS-STAGE circuit attempt=2'), 1, 'the second real circuit attempt must appear once in the selected request body');
      for (const stage of DOWNSTREAM) {
        assert.equal(countIn(finalTexts, promptMarker(stage)), 0, 'the withheld campaign must never expose a ' + stage + ' stage prompt');
      }

      const assistantTexts = events.filter((event) => event.type === 'assistant/message').map((event) => textOf(event.data.message));
      assert.equal(assistantTexts.length, 3, 'two circuit replies plus the final host reply must be the only real assistant messages');
      assert.equal(assistantTexts.filter((text) => text.includes(reply.deny)).length, state.firstScheduling.length, 'each circuit attempt must persist its real assistant reply');
      assert.equal(assistantTexts.some((text) => text.includes(replyMarker('molecular'))), false, 'no downstream model reply may be recorded');

      const stageUserEvents = events.filter((event) => event.type === 'user/message' && DOWNSTREAM.concat('circuit').some((stage) => textOf(event.data).includes(promptMarker(stage))));
      assert.equal(stageUserEvents.length, state.firstScheduling.length, 'each real circuit attempt must enter as one user/message event');
      assert.equal(
        stageUserEvents.filter((event) => event.data?.source?.kind !== 'runtime-context').length,
        state.firstScheduling.length,
        'real stage input must be attributed to the user, not to the host runtime context',
      );
      assert.ok(events.filter((event) => event.type === 'turn/end').length >= state.firstScheduling.length + 1, 'each stage turn and the final turn must end');

      for (const method of ['followup', 'send', 'steer', 'inject', 'cancel', 'whenIdle', 'runMaintenance']) {
        assert.equal(typeof agent[method], 'function', 'native Agent must keep its ' + method + '() protocol; the extension must not replace the agent loop');
      }
      assert.ok(agent.session && typeof agent.session.append === 'function', 'the extension must leave the native session-backed Agent intact');
      const published = ctx.agents.get(agent.id);
      assert.ok(published && published.id === agent.id, 'the native agent must remain published in the real registry');

      const snapshot = await ctx.sessionQuery.readSession(agent.id);
      assert.equal(snapshot.session.id, agent.id, 'native sessionQuery must read back the same real session');
      assert.ok(Array.isArray(snapshot.events) && snapshot.events.length > 0, 'the real session log must replay');
      assert.ok(snapshot.events.some((event) => event.type === 'request/header'), 'the native session must persist the model request header');
      assert.ok(snapshot.events.some((event) => event.type === 'request/context'), 'the native session must persist the model request context');
      const firstSystem = snapshot.events.findIndex((event) => event.type === 'system/message');
      const firstUser = snapshot.events.findIndex((event) => event.type === 'user/message');
      assert.ok(firstSystem >= 0, 'the native session must materialize a system/message head');
      assert.ok(firstUser < 0 || firstSystem < firstUser, 'the system/message head must precede the first user surface message');
      const replayedAssistant = snapshot.events.filter((event) => event.type === 'assistant/message').map((event) => textOf(event.data.message));
      assert.equal(replayedAssistant.filter((text) => text.includes(reply.deny)).length, state.firstScheduling.length, 'the persisted log must replay every real circuit reply');
      assert.equal(replayedAssistant.length, 3, 'the persisted log must replay the two circuit replies and the final reply');
      const replayedPrompts = snapshot.events.filter((event) => event.type === 'user/message' && DOWNSTREAM.concat('circuit').some((stage) => textOf(event.data).includes(promptMarker(stage))));
      assert.equal(replayedPrompts.length, state.firstScheduling.length, 'the persisted log must replay every real circuit prompt');
      assert.ok(snapshot.events.filter((event) => event.type === 'turn/end').length >= state.firstScheduling.length + 1, 'the persisted log must contain completed turns for the stage and final requests');
    },
  });

  // Campaign 2: every stage passes its deterministic gates (the molecular
  // sceptic is critical and downgrades the dossier but never vetoes); the four
  // stages must run in paper order through four real model turns.
  await runTask({
    prompt: 'Report the four-stage campaign verdict, stage order, and remaining uncertainties.',
    responses: [
      reply.circuit,
      reply.molecular,
      reply.modality,
      reply.clinical,
      'All four stages passed in order; the critical molecular sceptic kept the dossier PLAUSIBLE without vetoing it.',
    ],
    before: async (agent) => {
      const captured = [];
      ctx.on('session/event', (session, event) => {
        if (session && session.id === agent.id) captured.push(event);
      }, { global: true });
      const turn = async (text, label) => {
        const before = captured.filter((event) => event.type === 'assistant/message').length;
        agent.followup({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        });
        await agent.whenIdle();
        const replies = captured.filter((event) => event.type === 'assistant/message');
        assert.ok(replies.length > before, label + ' must produce a real assistant/message event');
        const answer = textOf(replies[replies.length - 1].data.message);
        assert.ok(answer.length > 0, label + ' must produce a non-empty real assistant reply');
        return answer;
      };

      const brief = 'Dravet syndrome: release serotonergic autoinhibition';
      for (const stage of STAGE_ORDER) {
        svc.registerStage(stage, async () => {
          state.secondScheduling.push({ stage });
          const answer = await turn(stagePrompt(stage, 1, brief), stage + ' stage');
          return outputFromReply(answer);
        });
      }
      const dossier = await svc.run(brief, { campaignScope: SCOPE });
      assert.deepEqual(state.secondScheduling.map((entry) => entry.stage), STAGE_ORDER, 'the passing campaign must schedule all four stages in paper order');
      assert.equal(dossier.verdict, 'PLAUSIBLE', 'a critical sceptic must downgrade a gate-passing campaign to PLAUSIBLE, not exclude it');
      assert.deepEqual(dossier.gateTrace.map((trace) => trace.stage), STAGE_ORDER, 'the dossier gate trace must cover all four admitted stages in order');
      assert.ok(dossier.evidence.length >= 4, 'a four-stage admitted campaign must collect its graded evidence');
      assert.ok(
        dossier.uncertainties.some((item) => item && item.stage === 'molecular' && item.severity === 'critical'),
        'the molecular critical sceptic must surface as an uncertainty',
      );
      assert.equal(dossier.validationPackage.falsifiable, true, 'a non-EXCLUDED dossier must keep a falsifiable validation package');
      assert.ok(Array.isArray(dossier.validationPackage.requiredChecks) && dossier.validationPackage.requiredChecks.length >= 1, 'the validation package must name its checks');
      state.second = dossier;
    },
    after: async (agent, { requests, events }) => {
      assert.equal(requests.length, 5, 'four stage turns plus the final prompt must issue exactly five model requests, got ' + requests.length);
      assert.equal(requests.length, state.secondScheduling.length + 1, 'every scheduled stage must produce exactly one model request');

      // Timing-correct visibility: request i carries prompts for stages 0..i
      // and replies only for stages 0..i-1. This is what separates a stage
      // prompt from the reply that a later turn produces.
      for (let index = 0; index < requests.length; index += 1) {
        const texts = requestText(requests[index]);
        for (let stageIndex = 0; stageIndex < STAGE_ORDER.length; stageIndex += 1) {
          const stage = STAGE_ORDER[stageIndex];
          assert.equal(
            countIn(texts, promptMarker(stage)),
            stageIndex <= index ? 1 : 0,
            'request ' + index + ' must carry the ' + stage + ' prompt exactly once iff its stage has started',
          );
          assert.equal(
            countIn(texts, replyMarker(stage)),
            stageIndex < index ? 1 : 0,
            'request ' + index + ' must carry the ' + stage + ' reply exactly once iff the earlier turn produced it',
          );
        }
      }

      const clinicalTexts = requestText(requests[3]);
      const clinicalJoined = clinicalTexts.join('\n');
      const promptPositions = STAGE_ORDER.map((stage) => clinicalJoined.indexOf(promptMarker(stage)));
      assert.ok(promptPositions.every((position) => position >= 0), 'all four lower-case stage prompts must be model-visible by the clinical request');
      assert.deepEqual(promptPositions.slice().sort((a, b) => a - b), promptPositions, 'the selected clinical request must show the stage prompts in paper order');
      assert.equal(countIn(clinicalTexts, replyMarker('clinical')), 0, 'the clinical reply marker cannot appear in the request that produces it');
      for (const stage of ['circuit', 'molecular', 'modality']) {
        assert.equal(countIn(clinicalTexts, replyMarker(stage)), 1, 'the ' + stage + ' reply must already be model-visible in the clinical request');
      }

      const finalTexts = requestText(requests[4]);
      const finalJoined = finalTexts.join('\n');
      assert.ok(finalJoined.includes('Report the four-stage campaign verdict'), 'the host prompt must be the final model-visible user turn');
      assert.equal(countIn(finalTexts, 'Report the four-stage campaign verdict'), 1, 'the host prompt must appear exactly once in the final request body');
      for (const stage of STAGE_ORDER) {
        assert.equal(countIn(finalTexts, promptMarker(stage)), 1, 'the persisted history must carry the ' + stage + ' prompt exactly once');
        assert.equal(countIn(finalTexts, replyMarker(stage)), 1, 'the persisted history must carry the ' + stage + ' reply exactly once');
      }
      const finalPromptPositions = STAGE_ORDER.map((stage) => finalJoined.indexOf(promptMarker(stage)));
      assert.deepEqual(finalPromptPositions.slice().sort((a, b) => a - b), finalPromptPositions, 'the final request must preserve the four-stage order');

      const assistantTexts = events.filter((event) => event.type === 'assistant/message').map((event) => textOf(event.data.message));
      assert.equal(assistantTexts.length, 5, 'four stage replies plus the final reply must be the only real assistant messages');
      for (const replyText of [reply.circuit, reply.molecular, reply.modality, reply.clinical]) {
        assert.equal(assistantTexts.filter((text) => text.includes(replyText)).length, 1, 'each real stage reply must be recorded exactly once: ' + replyText);
      }
      const stageUserEvents = events.filter((event) => event.type === 'user/message' && STAGE_ORDER.some((stage) => textOf(event.data).includes(promptMarker(stage))));
      assert.equal(stageUserEvents.length, 4, 'each real stage prompt must enter as exactly one user/message event');
      for (const event of stageUserEvents) {
        assert.notEqual(event.data?.source?.kind, 'runtime-context', 'a real stage prompt must not be attributed to host runtime context');
      }
      assert.ok(events.filter((event) => event.type === 'turn/end').length >= 5, 'all five real turns must end');

      for (const method of ['followup', 'send', 'steer', 'inject', 'cancel', 'whenIdle', 'runMaintenance']) {
        assert.equal(typeof agent[method], 'function', 'native Agent must keep its ' + method + '() protocol in the second campaign');
      }
      assert.ok(agent.session && typeof agent.session.append === 'function', 'the native session-backed Agent must remain intact');
      const published = ctx.agents.get(agent.id);
      assert.ok(published && published.id === agent.id, 'the native agent must remain published in the real registry');

      const snapshot = await ctx.sessionQuery.readSession(agent.id);
      assert.equal(snapshot.session.id, agent.id, 'native sessionQuery must read back the second real session');
      assert.ok(Array.isArray(snapshot.events) && snapshot.events.length > 0, 'the second real session log must replay');
      assert.ok(snapshot.events.some((event) => event.type === 'request/header'), 'the second session must persist the native model request header');
      assert.ok(snapshot.events.some((event) => event.type === 'request/context'), 'the second session must persist the native model request context');
      const firstSystem = snapshot.events.findIndex((event) => event.type === 'system/message');
      const firstUser = snapshot.events.findIndex((event) => event.type === 'user/message');
      assert.ok(firstSystem >= 0, 'the native session must materialize a system/message head');
      assert.ok(firstUser < 0 || firstSystem < firstUser, 'the system/message head must precede the first user surface message');
      const replayedAssistant = snapshot.events.filter((event) => event.type === 'assistant/message').map((event) => textOf(event.data.message));
      assert.equal(replayedAssistant.length, 5, 'the persisted log must replay the four stage replies and the final reply');
      for (const replyText of [reply.circuit, reply.molecular, reply.modality, reply.clinical]) {
        assert.equal(replayedAssistant.filter((text) => text.includes(replyText)).length, 1, 'the persisted log must replay the real reply exactly once: ' + replyText);
      }
      const replayedPrompts = snapshot.events.filter((event) => event.type === 'user/message' && STAGE_ORDER.some((stage) => textOf(event.data).includes(promptMarker(stage))));
      assert.equal(replayedPrompts.length, 4, 'the persisted log must replay all four real stage prompts');
      for (const stage of STAGE_ORDER) {
        assert.equal(replayedPrompts.filter((event) => textOf(event.data).includes(promptMarker(stage))).length, 1, 'the persisted log must carry the ' + stage + ' prompt exactly once');
      }
      assert.ok(snapshot.events.filter((event) => event.type === 'turn/end').length >= 5, 'the persisted log must contain five completed turns');

      assert.ok(state.first && state.second, 'both campaigns must have produced real service dossiers');
      assert.notEqual(state.second.id, state.first.id, 'each campaign dossier must be a distinct object');
      assert.deepEqual(state.firstScheduling.map((entry) => entry.stage), ['circuit', 'circuit'], 'the withheld campaign must show two real circuit attempts and no downstream stage');
      assert.equal(state.secondScheduling.length, 4, 'the passing campaign must show four real stage turns');
      assert.notDeepEqual(state.secondScheduling.map((entry) => entry.stage), state.firstScheduling.map((entry) => entry.stage), 'different gate states must schedule observably different work');
      const repeats = svc.getForbiddenRepeats();
      assert.ok(repeats.some((key) => key.startsWith('circuit:provenance:')), 'the first campaign rejection must persist as a forbidden repeat');
      assert.ok(repeats.some((key) => key.startsWith('circuit:shortcut:')), 'the circuit shortcut rejection must persist as a forbidden repeat');
    },
  });
}