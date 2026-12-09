// LOCKED: false
// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'circuitatlas-staged-gates';
export const inject = ['agents'];

const PREFIX = 'circuitatlasStagedGates';
const STAGE_ORDER = ['circuit', 'molecular', 'modality', 'clinical'];
const VERDICTS = new Set(['SUPPORTED', 'PLAUSIBLE', 'EXCLUDED']);
const SEVERITIES = new Set(['low', 'medium', 'high', 'critical']);
const PROVENANCE_RANK = { peer_reviewed: 3, preprint: 2, in_house: 2, canonical: 3, unknown: 0 };
const MIN_PROVENANCE_RANK = 2;
const PAYLOAD_TIER = { ion_conductance: 3, transporter_enzyme: 2, gpcr: 1 };
const MECHANISM_TEMPLATES = new Set([
  'cell_autonomous_excitability',
  'transmitter_supply',
  'ectopic_receptor',
  'extrinsic_glial_metabolic',
  'synaptic_structural',
]);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function nonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function finiteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function normalizeCampaignScope(value, label) {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  for (const entry of value) {
    if (!nonEmptyString(entry)) throw new TypeError(`${label} entries must be non-empty strings`);
  }
  return value.slice();
}

// Sign composition: corrective direction * excitability sign * circuit sign.
// Each factor must be +1 or -1. Returns the required intervention direction.
export function composeSign(correctiveDirection, excitabilitySign, circuitSign) {
  for (const [label, v] of [
    ['correctiveDirection', correctiveDirection],
    ['excitabilitySign', excitabilitySign],
    ['circuitSign', circuitSign],
  ]) {
    if (v !== 1 && v !== -1) {
      throw new TypeError(`${label} must be +1 or -1, got ${String(v)}`);
    }
  }
  return correctiveDirection * excitabilitySign * circuitSign;
}

// Provenance grading: an evidence item is admissible only if its source type
// reaches the minimum rank and it carries a resolvable identifier.
export function gradeProvenance(evidence) {
  if (!Array.isArray(evidence)) throw new TypeError('evidence must be an array');
  const graded = [];
  for (const item of evidence) {
    if (!isPlainObject(item)) throw new TypeError('evidence item must be an object');
    const sourceType = nonEmptyString(item.sourceType) ? item.sourceType : 'unknown';
    const rank = Object.prototype.hasOwnProperty.call(PROVENANCE_RANK, sourceType)
      ? PROVENANCE_RANK[sourceType]
      : 0;
    const hasId = nonEmptyString(item.id);
    graded.push({
      id: hasId ? item.id : null,
      sourceType,
      rank,
      admissible: rank >= MIN_PROVENANCE_RANK && hasId,
    });
  }
  return graded;
}

// Shortcut exclusion: a molecular candidate may not be reached through a direct
// disease->gene, disease->protein or disease-model association. A direct
// disease->molecule edge is the minimal forbidden path, so a single-edge path
// must be classified rather than rejected as malformed. Only a non-array or an
// empty path, and a non-object edge, are malformed input.
export function isShortcutPath(path) {
  if (!Array.isArray(path) || path.length === 0) {
    throw new TypeError('path must be a non-empty array of edge objects');
  }
  for (const edge of path) {
    if (!isPlainObject(edge)) throw new TypeError('path edge must be an object');
    const from = nonEmptyString(edge.from) ? edge.from : '';
    const to = nonEmptyString(edge.to) ? edge.to : '';
    const relation = nonEmptyString(edge.relation) ? edge.relation : '';
    if (from === 'disease' && (to === 'gene' || to === 'protein')) return true;
    if (from === 'disease' && to === 'disease_model') return true;
    if (relation === 'associated_with' && from === 'disease') return true;
  }
  return false;
}

// Level-jump completeness: a chain must not skip an intermediate biological
// level. Levels are ordered; each consecutive pair may advance by at most one.
const LEVEL_ORDER = ['disease', 'phenotype', 'circuit', 'cell_type', 'molecular'];

export function checkLevelJump(levels) {
  if (!Array.isArray(levels) || levels.length === 0) {
    throw new TypeError('levels must be a non-empty array');
  }
  for (const l of levels) {
    if (!LEVEL_ORDER.includes(l)) throw new TypeError(`unknown level: ${String(l)}`);
  }
  for (let i = 1; i < levels.length; i += 1) {
    const prev = LEVEL_ORDER.indexOf(levels[i - 1]);
    const cur = LEVEL_ORDER.indexOf(levels[i]);
    if (cur - prev > 1) return { ok: false, jumpFrom: levels[i - 1], jumpTo: levels[i] };
    if (cur < prev) return { ok: false, jumpFrom: levels[i - 1], jumpTo: levels[i] };
  }
  return { ok: true };
}

// Structural viability: mechanism template must be known and the payload tier
// must be resolvable; EXCLUDED hypotheses are structurally impossible.
export function checkStructuralViability(hypothesis) {
  if (!isPlainObject(hypothesis)) throw new TypeError('hypothesis must be an object');
  const template = hypothesis.mechanismTemplate;
  if (!MECHANISM_TEMPLATES.has(template)) {
    return { ok: false, reason: `unknown mechanism template: ${String(template)}` };
  }
  const tier = PAYLOAD_TIER[hypothesis.payloadClass];
  if (!finiteNumber(tier)) {
    return { ok: false, reason: `unknown payload class: ${String(hypothesis.payloadClass)}` };
  }
  return { ok: true, tier };
}

// Population scope: the hypothesis must name a target population and the
// population must be within the declared campaign scope. Matching is exact.
export function checkPopulationScope(hypothesis, campaignScope) {
  if (!isPlainObject(hypothesis)) throw new TypeError('hypothesis must be an object');
  if (!Array.isArray(campaignScope)) throw new TypeError('campaignScope must be an array');
  const pop = hypothesis.population;
  if (!nonEmptyString(pop)) return { ok: false, reason: 'missing population' };
  if (!campaignScope.includes(pop)) {
    return { ok: false, reason: `population out of scope: ${pop}` };
  }
  return { ok: true };
}

// Full deterministic gate set for one stage output.
export function evaluateGates(stageOutput, campaignScope) {
  if (!isPlainObject(stageOutput)) throw new TypeError('stageOutput must be an object');
  const failures = [];

  const graded = gradeProvenance(stageOutput.evidence || []);
  const admissible = graded.filter((g) => g.admissible);
  if (admissible.length === 0) failures.push('provenance: no admissible evidence');

  if (Array.isArray(stageOutput.path) && isShortcutPath(stageOutput.path)) {
    failures.push('shortcut: disease-molecule association used');
  }

  if (Array.isArray(stageOutput.levels)) {
    const lj = checkLevelJump(stageOutput.levels);
    if (!lj.ok) failures.push(`level_jump: ${lj.jumpFrom} -> ${lj.jumpTo}`);
  } else {
    failures.push('level_jump: missing levels');
  }

  if (isPlainObject(stageOutput.hypothesis)) {
    const sv = checkStructuralViability(stageOutput.hypothesis);
    if (!sv.ok) failures.push(`structural: ${sv.reason}`);
    const ps = checkPopulationScope(stageOutput.hypothesis, campaignScope);
    if (!ps.ok) failures.push(`population: ${ps.reason}`);
  } else {
    failures.push('structural: missing hypothesis');
  }

  if (finiteNumber(stageOutput.correctiveDirection) &&
      finiteNumber(stageOutput.excitabilitySign) &&
      finiteNumber(stageOutput.circuitSign)) {
    try {
      const dir = composeSign(
        stageOutput.correctiveDirection,
        stageOutput.excitabilitySign,
        stageOutput.circuitSign,
      );
      if (dir !== 1 && dir !== -1) failures.push('sign: non-unit composition');
    } catch (err) {
      failures.push(`sign: ${err.message}`);
    }
  } else {
    failures.push('sign: missing sign factors');
  }

  return { passed: failures.length === 0, failures, gradedEvidence: graded };
}

// Sceptic scoring: severity only, never a veto.
export function scoreSceptic(assessment) {
  if (!isPlainObject(assessment)) throw new TypeError('assessment must be an object');
  const severity = assessment.severity;
  if (!SEVERITIES.has(severity)) {
    throw new TypeError(`unknown severity: ${String(severity)}`);
  }
  const score = finiteNumber(assessment.score) ? assessment.score : 0;
  return { severity, score, veto: false };
}

// Verdict assignment from gate outcome and sceptic severity.
export function assignVerdict(gateResult, sceptic) {
  if (!isPlainObject(gateResult)) throw new TypeError('gateResult must be an object');
  if (!isPlainObject(sceptic)) throw new TypeError('sceptic must be an object');
  if (gateResult.passed) {
    return sceptic.severity === 'critical' ? 'PLAUSIBLE' : 'SUPPORTED';
  }
  const structural = (gateResult.failures || []).some((f) => f.startsWith('structural:'));
  return structural ? 'EXCLUDED' : 'PLAUSIBLE';
}

// Coordinator: runs ordered stages with bounded re-trigger on gate failure.
// A stage output is admitted to the next stage only after its deterministic
// gates pass; once a stage cannot pass within the retry budget the campaign is
// withheld instead of advancing, and its dossier exposes the failure trace.
//
// Campaign scope is a per-campaign input: the population gate is only
// meaningful against the populations declared for the campaign being run, and
// an installed Entry exposes no configuration, so run(brief, {campaignScope})
// supplies it. The apply-time scope stays the default and is never widened by
// a campaign run.
export function createCoordinator(options = {}) {
  const maxRetries = Number.isInteger(options.maxRetries) && options.maxRetries >= 0
    ? options.maxRetries
    : 1;
  const defaultCampaignScope = Array.isArray(options.campaignScope)
    ? normalizeCampaignScope(options.campaignScope, 'campaignScope')
    : [];
  const handlers = isPlainObject(options.handlers) ? { ...options.handlers } : {};
  // Exact rejection signatures are what withhold a repeated attempt. The
  // per-gate-family keys below are the persisted, auditable forbidden-repeat
  // records for the campaign dossier.
  const rejectionSignatures = new Set();
  const forbiddenRepeats = new Set();
  const episodic = [];

  function registerStage(stage, handler) {
    if (!STAGE_ORDER.includes(stage)) throw new TypeError(`unknown stage: ${String(stage)}`);
    if (typeof handler !== 'function') throw new TypeError('handler must be a function');
    handlers[stage] = handler;
  }

  function resolveCampaignScope(runOptions) {
    if (runOptions === undefined) return defaultCampaignScope.slice();
    if (!isPlainObject(runOptions)) throw new TypeError('run options must be an object');
    if (!Object.prototype.hasOwnProperty.call(runOptions, 'campaignScope') ||
        runOptions.campaignScope === undefined) {
      return defaultCampaignScope.slice();
    }
    return normalizeCampaignScope(runOptions.campaignScope, 'campaignScope');
  }

  async function runStage(stage, brief, priorOutputs, campaignScope) {
    const handler = handlers[stage];
    if (typeof handler !== 'function') {
      throw new Error(`no handler registered for stage: ${stage}`);
    }
    let attempt = 0;
    let lastFailure = null;
    while (attempt <= maxRetries) {
      const output = await handler({ stage, brief, priorOutputs, attempt });
      const gate = evaluateGates(output, campaignScope);
      const sceptic = scoreSceptic(output.sceptic || { severity: 'low', score: 0 });
      const verdict = assignVerdict(gate, sceptic);
      const record = {
        stage,
        attempt,
        verdict,
        gate,
        sceptic,
        output,
      };
      episodic.push(record);
      if (gate.passed) return record;
      lastFailure = record;
      const failures = gate.failures || [];
      const signature = `${stage}:${failures.join('|')}`;
      if (rejectionSignatures.has(signature)) {
        return { ...record, verdict: 'EXCLUDED', repeated: true };
      }
      rejectionSignatures.add(signature);
      forbiddenRepeats.add(signature);
      for (const failure of failures) forbiddenRepeats.add(`${stage}:${failure}`);
      attempt += 1;
    }
    return lastFailure;
  }

  async function run(brief, runOptions) {
    if (!nonEmptyString(brief)) throw new TypeError('brief must be a non-empty string');
    const campaignScope = resolveCampaignScope(runOptions);
    const priorOutputs = [];
    const stageRecords = [];
    for (const stage of STAGE_ORDER) {
      const record = await runStage(stage, brief, priorOutputs, campaignScope);
      stageRecords.push(record);
      // Admission invariant: a gate-failed output is never passed downstream
      // and the campaign is withheld from the report.
      if (!record.gate || record.gate.passed !== true) {
        return buildDossier(brief, stageRecords, 'EXCLUDED');
      }
      priorOutputs.push(record.output);
    }
    const anyPlausible = stageRecords.some((r) => r.verdict === 'PLAUSIBLE');
    return buildDossier(brief, stageRecords, anyPlausible ? 'PLAUSIBLE' : 'SUPPORTED');
  }

  function buildDossier(brief, stageRecords, verdict) {
    const evidence = [];
    const assumptions = [];
    const uncertainties = [];
    const gateTrace = [];
    for (const r of stageRecords) {
      gateTrace.push({ stage: r.stage, attempt: r.attempt, verdict: r.verdict, failures: r.gate.failures });
      for (const g of r.gate.gradedEvidence || []) {
        if (g.admissible) evidence.push({ stage: r.stage, id: g.id, sourceType: g.sourceType });
      }
      if (r.sceptic.severity === 'high' || r.sceptic.severity === 'critical') {
        uncertainties.push({ stage: r.stage, severity: r.sceptic.severity });
      }
      if (r.verdict === 'PLAUSIBLE') {
        assumptions.push({ stage: r.stage, note: 'chain coherent with named gaps' });
      }
    }
    return {
      id: randomUUID(),
      brief,
      verdict,
      evidence,
      assumptions,
      uncertainties,
      gateTrace,
      validationPackage: {
        falsifiable: verdict !== 'EXCLUDED',
        requiredChecks: ['sign_consistency', 'provenance_admissible', 'population_in_scope'],
      },
    };
  }

  return {
    registerStage,
    run,
    getEpisodic: () => episodic.slice(),
    getForbiddenRepeats: () => Array.from(forbiddenRepeats),
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const coordinator = createCoordinator({
    maxRetries: config.maxRetries,
    campaignScope: config.campaignScope,
    handlers: config.handlers,
  });
  const service = {
    name: PREFIX,
    stageOrder: STAGE_ORDER.slice(),
    registerStage: coordinator.registerStage,
    run: coordinator.run,
    getEpisodic: coordinator.getEpisodic,
    getForbiddenRepeats: coordinator.getForbiddenRepeats,
    evaluateGates,
    composeSign,
    gradeProvenance,
    isShortcutPath,
    checkLevelJump,
    checkStructuralViability,
    checkPopulationScope,
    scoreSceptic,
    assignVerdict,
  };
  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {});
  }
  return service;
}