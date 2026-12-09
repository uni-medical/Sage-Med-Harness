// LOCKED: false
// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

const PREFIX = 'esm-eval';
const SERVICE_NAME = `${PREFIX}:evaluator`;
const SESSION_SDK = '@deepseek-ai/dsh-session';
// The audit summary is a host plugin record, not a raw session event:
// `appendPluginRecord` validates the `plugin:` grammar, marks the event
// `ignorable`, and commits it to the append-only log. A bare
// `esm-eval/evaluation` event is unknown to the host and not ignorable, so
// native replay (`sessionQuery.readSession`) refuses the whole session log.
export const RECORD_TYPE = `plugin:${PREFIX}/evaluation`;

const DEFAULT_CONFIG = {
  lossThreshold: 0.05,
  requireMonotonicCumulative: true,
  requireMassConservation: true,
  massTolerance: 1e-6,
  nonNegativeTolerance: 1e-9,
  maxRecordedEvaluations: 500,
};

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function normalizeConfig(config) {
  const cfg = { ...DEFAULT_CONFIG };
  if (config && typeof config === 'object') {
    for (const key of Object.keys(DEFAULT_CONFIG)) {
      if (config[key] !== undefined) cfg[key] = config[key];
    }
  }
  if (!isFiniteNumber(cfg.lossThreshold) || cfg.lossThreshold < 0) {
    throw new Error(`${PREFIX}: lossThreshold must be a non-negative finite number`);
  }
  if (!isFiniteNumber(cfg.massTolerance) || cfg.massTolerance < 0) {
    throw new Error(`${PREFIX}: massTolerance must be a non-negative finite number`);
  }
  if (!isFiniteNumber(cfg.nonNegativeTolerance) || cfg.nonNegativeTolerance < 0) {
    throw new Error(`${PREFIX}: nonNegativeTolerance must be a non-negative finite number`);
  }
  if (!Number.isInteger(cfg.maxRecordedEvaluations) || cfg.maxRecordedEvaluations < 1) {
    throw new Error(`${PREFIX}: maxRecordedEvaluations must be a positive integer`);
  }
  cfg.requireMonotonicCumulative = Boolean(cfg.requireMonotonicCumulative);
  cfg.requireMassConservation = Boolean(cfg.requireMassConservation);
  return cfg;
}

// ---------------------------------------------------------------------------
// Layer 1: structural verification against an approved flow graph.
// ---------------------------------------------------------------------------

export function checkStructure(candidate, approvedGraph) {
  const issues = [];
  if (!candidate || typeof candidate !== 'object') {
    return { layer: 'structure', passed: false, issues: [{ code: 'candidate-missing', message: 'candidate model is required' }] };
  }
  if (!approvedGraph || typeof approvedGraph !== 'object') {
    return { layer: 'structure', passed: false, issues: [{ code: 'graph-missing', message: 'approved flow graph is required' }] };
  }
  const approvedCompartments = Array.isArray(approvedGraph.compartments) ? approvedGraph.compartments : [];
  const approvedTransitions = Array.isArray(approvedGraph.transitions) ? approvedGraph.transitions : [];
  if (approvedCompartments.length === 0) {
    issues.push({ code: 'graph-empty', message: 'approved flow graph declares no compartments' });
  }
  const candidateCompartments = Array.isArray(candidate.compartments) ? candidate.compartments : [];
  const candidateTransitions = Array.isArray(candidate.transitions) ? candidate.transitions : [];

  const approvedSet = new Set(approvedCompartments);
  const candidateSet = new Set(candidateCompartments);

  for (const c of approvedCompartments) {
    if (!candidateSet.has(c)) {
      issues.push({ code: 'missing-compartment', compartment: c, message: `required compartment ${c} is absent from candidate` });
    }
  }
  for (const c of candidateCompartments) {
    if (!approvedSet.has(c)) {
      issues.push({ code: 'unapproved-compartment', compartment: c, message: `compartment ${c} is not in the approved flow graph` });
    }
  }

  const approvedEdgeKeys = new Set(approvedTransitions.map((t) => `${t.from}->${t.to}`));
  for (const t of candidateTransitions) {
    if (!t || typeof t.from !== 'string' || typeof t.to !== 'string') {
      issues.push({ code: 'malformed-transition', message: 'transition must have string from/to' });
      continue;
    }
    const key = `${t.from}->${t.to}`;
    if (!approvedEdgeKeys.has(key)) {
      issues.push({ code: 'unapproved-transition', transition: key, message: `transition ${key} is not permitted by the approved flow graph` });
    }
  }
  for (const t of approvedTransitions) {
    const key = `${t.from}->${t.to}`;
    const present = candidateTransitions.some((ct) => ct && ct.from === t.from && ct.to === t.to);
    if (!present) {
      issues.push({ code: 'missing-transition', transition: key, message: `approved transition ${key} is absent from candidate` });
    }
  }

  return { layer: 'structure', passed: issues.length === 0, issues };
}

// ---------------------------------------------------------------------------
// Layer 2: numerical verification of simulated trajectories.
// ---------------------------------------------------------------------------

export function checkNumerics(trajectory, options = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...options };
  const issues = [];
  if (!trajectory || typeof trajectory !== 'object') {
    return { layer: 'numerics', passed: false, issues: [{ code: 'trajectory-missing', message: 'trajectory is required' }] };
  }
  const states = trajectory.states;
  const parameters = trajectory.parameters || {};
  const cumulative = trajectory.cumulative || {};
  const population = trajectory.population;

  if (!states || typeof states !== 'object') {
    return { layer: 'numerics', passed: false, issues: [{ code: 'states-missing', message: 'trajectory.states is required' }] };
  }

  const compartmentNames = Object.keys(states);
  if (compartmentNames.length === 0) {
    issues.push({ code: 'states-empty', message: 'trajectory.states declares no compartments' });
  }

  // Non-negativity and finiteness of states.
  for (const name of compartmentNames) {
    const series = states[name];
    if (!Array.isArray(series)) {
      issues.push({ code: 'state-not-array', compartment: name, message: `state series for ${name} must be an array` });
      continue;
    }
    for (let i = 0; i < series.length; i += 1) {
      const v = series[i];
      if (!isFiniteNumber(v)) {
        issues.push({ code: 'non-finite-state', compartment: name, index: i, message: `state ${name}[${i}] is not finite` });
        break;
      }
      if (v < -cfg.nonNegativeTolerance) {
        issues.push({ code: 'negative-state', compartment: name, index: i, value: v, message: `state ${name}[${i}] is negative (${v})` });
        break;
      }
    }
  }

  // Non-negativity and finiteness of parameters.
  for (const name of Object.keys(parameters)) {
    const v = parameters[name];
    if (!isFiniteNumber(v)) {
      issues.push({ code: 'non-finite-parameter', parameter: name, message: `parameter ${name} is not finite` });
    } else if (v < -cfg.nonNegativeTolerance) {
      issues.push({ code: 'negative-parameter', parameter: name, value: v, message: `parameter ${name} is negative (${v})` });
    }
  }

  // Mass conservation over non-terminal compartments.
  if (cfg.requireMassConservation) {
    const terminal = new Set(Array.isArray(trajectory.terminalCompartments) ? trajectory.terminalCompartments : ['D']);
    const conserved = compartmentNames.filter((n) => !terminal.has(n));
    if (conserved.length > 0 && isFiniteNumber(population)) {
      const lengths = conserved.map((n) => (Array.isArray(states[n]) ? states[n].length : 0));
      const steps = Math.min(...lengths);
      for (let i = 0; i < steps; i += 1) {
        let sum = 0;
        let ok = true;
        for (const n of conserved) {
          const v = states[n][i];
          if (!isFiniteNumber(v)) { ok = false; break; }
          sum += v;
        }
        if (!ok) break;
        if (Math.abs(sum - population) > cfg.massTolerance) {
          issues.push({
            code: 'mass-imbalance',
            index: i,
            observed: sum,
            expected: population,
            message: `conserved mass at step ${i} is ${sum}, expected ${population}`,
          });
          break;
        }
      }
    }
  }

  // Monotonicity of cumulative quantities.
  if (cfg.requireMonotonicCumulative) {
    for (const name of Object.keys(cumulative)) {
      const series = cumulative[name];
      if (!Array.isArray(series)) {
        issues.push({ code: 'cumulative-not-array', quantity: name, message: `cumulative ${name} must be an array` });
        continue;
      }
      for (let i = 1; i < series.length; i += 1) {
        const prev = series[i - 1];
        const cur = series[i];
        if (!isFiniteNumber(prev) || !isFiniteNumber(cur)) {
          issues.push({ code: 'non-finite-cumulative', quantity: name, index: i, message: `cumulative ${name}[${i}] is not finite` });
          break;
        }
        if (cur < prev - cfg.nonNegativeTolerance) {
          issues.push({
            code: 'non-monotonic-cumulative',
            quantity: name,
            index: i,
            previous: prev,
            current: cur,
            message: `cumulative ${name} decreased from ${prev} to ${cur} at step ${i}`,
          });
          break;
        }
      }
    }
  }

  return { layer: 'numerics', passed: issues.length === 0, issues };
}

// ---------------------------------------------------------------------------
// Layer 3: scenario / counterfactual ordering checks.
// ---------------------------------------------------------------------------

export function checkScenarios(scenarioResults, expectations) {
  const issues = [];
  if (!Array.isArray(scenarioResults)) {
    return { layer: 'scenario', passed: false, issues: [{ code: 'scenarios-missing', message: 'scenarioResults must be an array' }] };
  }
  if (!Array.isArray(expectations)) {
    return { layer: 'scenario', passed: false, issues: [{ code: 'expectations-missing', message: 'expectations must be an array' }] };
  }
  const byId = new Map();
  for (const r of scenarioResults) {
    if (r && typeof r.id === 'string') byId.set(r.id, r);
  }
  for (const exp of expectations) {
    if (!exp || typeof exp !== 'object') {
      issues.push({ code: 'malformed-expectation', message: 'expectation must be an object' });
      continue;
    }
    const { lower, higher, metric, direction } = exp;
    if (typeof lower !== 'string' || typeof higher !== 'string' || typeof metric !== 'string') {
      issues.push({ code: 'malformed-expectation', message: 'expectation requires lower, higher and metric strings' });
      continue;
    }
    const a = byId.get(lower);
    const b = byId.get(higher);
    if (!a || !b) {
      issues.push({ code: 'scenario-missing', message: `scenario ${!a ? lower : higher} has no result` });
      continue;
    }
    const va = a.metrics && a.metrics[metric];
    const vb = b.metrics && b.metrics[metric];
    if (!isFiniteNumber(va) || !isFiniteNumber(vb)) {
      issues.push({ code: 'metric-missing', metric, message: `metric ${metric} missing for ${lower}/${higher}` });
      continue;
    }
    // `direction` names the side that carries the expected bound, not the
    // comparison operator: `lower` bounds the lower-named scenario from above
    // (va <= vb), while `higher` bounds the higher-named scenario from below
    // (vb >= va). Both therefore assert the same ordering, and a `higher`
    // expectation is not accidentally inverted.
    const dir = direction === 'lower' ? 'lower' : 'higher';
    const ok = dir === 'lower' ? va <= vb : vb >= va;
    if (!ok) {
      issues.push({
        code: 'scenario-ordering-violated',
        metric,
        lower,
        higher,
        lowerValue: va,
        higherValue: vb,
        message: dir === 'lower'
          ? `expected ${lower}.${metric} (${va}) to be <= ${higher}.${metric} (${vb})`
          : `expected ${higher}.${metric} (${vb}) to be >= ${lower}.${metric} (${va})`,
      });
    }
  }
  return { layer: 'scenario', passed: issues.length === 0, issues };
}

// ---------------------------------------------------------------------------
// Layer 4: diagnosis -> structured structural revision directives.
// ---------------------------------------------------------------------------

const DIAGNOSIS_RULES = [
  { code: 'missing-compartment', directive: 'add-compartment', hint: 'add the missing compartment to the candidate model' },
  { code: 'unapproved-compartment', directive: 'remove-compartment', hint: 'remove the compartment not justified by the scenario' },
  { code: 'missing-transition', directive: 'add-transition', hint: 'add the approved transition path' },
  { code: 'unapproved-transition', directive: 'remove-transition', hint: 'remove the transition not permitted by the approved flow graph' },
  { code: 'negative-state', directive: 'revise-structure', hint: 'negative compartment values indicate incompatible compartmental logic; revise topology rather than clipping' },
  { code: 'negative-parameter', directive: 'revise-structure', hint: 'negative parameter indicates structural misspecification; revise topology rather than clipping' },
  { code: 'mass-imbalance', directive: 'fix-mass-balance', hint: 'add or remove depletion flows so conserved compartments sum to the population' },
  { code: 'non-monotonic-cumulative', directive: 'fix-cumulative-flow', hint: 'cumulative quantity decreased; check that the cumulative flow is one-directional' },
  { code: 'non-finite-state', directive: 'fix-numerics', hint: 'non-finite state indicates numerical instability; reduce step size or revise dynamics' },
  { code: 'non-finite-parameter', directive: 'fix-numerics', hint: 'non-finite parameter indicates numerical instability' },
  { code: 'scenario-ordering-violated', directive: 'add-mechanism', hint: 'scenario ordering violated; add the mechanism (e.g. waning, vaccination strata) that produces the expected direction' },
];

export function diagnose(layerResults) {
  const directives = [];
  const seen = new Set();
  for (const layer of layerResults) {
    if (!layer || layer.passed) continue;
    for (const issue of layer.issues || []) {
      const rule = DIAGNOSIS_RULES.find((r) => r.code === issue.code);
      const directive = rule ? rule.directive : 'manual-review';
      const hint = rule ? rule.hint : 'no automated directive; requires manual review';
      const key = `${directive}:${issue.code}:${issue.compartment || issue.transition || issue.quantity || issue.metric || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      directives.push({ layer: layer.layer, code: issue.code, directive, hint, detail: issue.message });
    }
  }
  return directives;
}

// ---------------------------------------------------------------------------
// Orchestration of the four layers.
// ---------------------------------------------------------------------------

export function evaluateCandidate(input, config = {}) {
  const cfg = normalizeConfig(config);
  if (!input || typeof input !== 'object') {
    throw new Error(`${PREFIX}: evaluation input is required`);
  }
  const { candidate, approvedGraph, trajectory, scenarioResults, expectations, loss } = input;
  const layers = [];
  layers.push(checkStructure(candidate, approvedGraph));
  layers.push(checkNumerics(trajectory, cfg));
  layers.push(checkScenarios(scenarioResults, expectations));

  const lossOk = isFiniteNumber(loss) && loss <= cfg.lossThreshold;
  const lossIssue = lossOk
    ? null
    : { code: 'loss-above-threshold', message: `loss ${loss} exceeds threshold ${cfg.lossThreshold}` };
  if (lossIssue) {
    layers.push({ layer: 'loss', passed: false, issues: [lossIssue] });
  } else {
    layers.push({ layer: 'loss', passed: true, issues: [] });
  }

  const directives = diagnose(layers);
  const accepted = layers.every((l) => l.passed);
  return {
    accepted,
    layers,
    directives,
    loss: isFiniteNumber(loss) ? loss : null,
    lossThreshold: cfg.lossThreshold,
  };
}

// ---------------------------------------------------------------------------
// Plugin wiring.
// ---------------------------------------------------------------------------

export const name = `${PREFIX}-evaluator`;
// The session SDK provides the only supported writer for `plugin:` records.
// Loading it is a real host service dependency, so it is declared and awaited
// during activation instead of being imported from the plugin package.
export const inject = ['loader'];

// The host may apply a plugin instance more than once (for example when a
// runtime self-check is invoked on a context where the plugin already ran).
// A second `provide` of the same service name throws, so registration is
// idempotent: the already-active service is returned unchanged.
const OBSERVED_SERVICES = new WeakSet();

function readSummaryForEvent(service, diagnostics) {
  try {
    const summary = service.summary();
    return {
      evaluations: summary.evaluations,
      accepted: summary.accepted,
      rejected: summary.rejected,
      directives: summary.directives,
    };
  } catch (error) {
    diagnostics.recordingFailures += 1;
    diagnostics.lastRecordingError = error instanceof Error ? error.message : String(error);
    return null;
  }
}

function publishEvaluation(session, payload, diagnostics, appendRecord) {
  queueMicrotask(() => {
    try {
      if (!session || typeof session.append !== 'function') {
        throw new Error('session does not support append');
      }
      // `appendPluginRecord` is the host SDK writer: it validates the data as
      // JSON, stamps `ignorable`, and publishes through the session's own
      // commit path so native replay accepts the record.
      appendRecord(session, RECORD_TYPE, payload);
    } catch (error) {
      diagnostics.recordingFailures += 1;
      diagnostics.lastRecordingError = error instanceof Error ? error.message : String(error);
    }
  });
}

function observeStepEnd(ctx, service, diagnostics, appendRecord) {
  if (OBSERVED_SERVICES.has(service)) return;
  if (typeof ctx.on !== 'function') return;
  OBSERVED_SERVICES.add(service);
  // `global: true` is required: the listener is registered on the plugin
  // context, while the observed session belongs to the agent's context.
  ctx.on('session/event', (session, event) => {
    if (!event || typeof event.type !== 'string') return;
    if (event.type !== 'step/end') return;
    // Snapshot synchronously so the event reflects the evaluation state at
    // the moment the step ended. Publication is deferred because the host
    // still holds the current append open while this listener runs.
    const payload = readSummaryForEvent(service, diagnostics);
    if (!payload) return;
    publishEvaluation(session, payload, diagnostics, appendRecord);
  }, { global: true });
}

async function loadSessionSdk(ctx) {
  if (!ctx || !ctx.loader || typeof ctx.loader.import !== 'function') {
    throw new Error(`${PREFIX}: the host loader service is required to record evaluations`);
  }
  const sdk = await ctx.loader.import(SESSION_SDK);
  if (!sdk || typeof sdk.appendPluginRecord !== 'function') {
    throw new Error(`${PREFIX}: ${SESSION_SDK} does not export appendPluginRecord`);
  }
  return sdk.appendPluginRecord;
}

export async function apply(ctx, config) {
  const cfg = normalizeConfig(config);

  const already = typeof ctx?.reflect?.get === 'function'
    ? ctx.reflect.get(SERVICE_NAME)
    : undefined;
  if (already && typeof already.evaluate === 'function') {
    return undefined;
  }

  // Resolve the host writer before publishing the service or observing
  // events: an active evaluator that cannot record its step/end audit trail
  // would fail silently at the only point the host reads it.
  const appendRecord = await loadSessionSdk(ctx);

  const records = [];
  const counters = { evaluations: 0, accepted: 0, rejected: 0, directives: 0 };
  const diagnostics = { recordingFailures: 0, lastRecordingError: null };

  const service = {
    evaluate(input) {
      const result = evaluateCandidate(input, cfg);
      counters.evaluations += 1;
      if (result.accepted) counters.accepted += 1;
      else counters.rejected += 1;
      counters.directives += result.directives.length;
      const record = {
        id: randomUUID(),
        at: Date.now(),
        accepted: result.accepted,
        loss: result.loss,
        failedLayers: result.layers.filter((l) => !l.passed).map((l) => l.layer),
        directives: result.directives,
      };
      records.push(record);
      if (records.length > cfg.maxRecordedEvaluations) records.shift();
      return result;
    },
    summary() {
      return {
        ...counters,
        recent: records.slice(-10),
        // Visible observation diagnostics: failures are counted instead of
        // being silently swallowed by the session listener.
        recording: { ...diagnostics },
      };
    },
    records() {
      return records.slice();
    },
  };

  ctx.provide(SERVICE_NAME, service);
  observeStepEnd(ctx, service, diagnostics, appendRecord);
  // An async apply must resolve to no effect: cordis owns service disposal.
  return undefined;
}
