// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'evalfeedback-seeded-defect-gates';
export const inject = ['sessions'];

const PREFIX = 'evalfeedback-seeded-defect-gates';
const SERVICE_KEY = `${PREFIX}:service`;
const DETERMINISM_CLASSES = new Set(['deterministic', 'prose-probe', 'human-adjudicated']);

function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertFunction(value, label) {
  if (typeof value !== 'function') {
    throw new TypeError(`${label} must be a function`);
  }
}

/**
 * A DSH session event carries its payload under `event.data` (for example
 * `turn/end` -> `{ turn, reason }`). Older/plain objects may still expose the
 * payload on the event itself, so read both without assuming a synthetic shape.
 */
function eventPayload(event) {
  if (event && event.data && typeof event.data === 'object') return event.data;
  return event && typeof event === 'object' ? event : {};
}

/**
 * A defect injector mutates a copy of the clean artifact text and returns the
 * mutated text. It must be pure with respect to its input string.
 */
export function defineInjector({ id, family, defectCode, apply }) {
  assertNonEmptyString(id, 'injector.id');
  assertNonEmptyString(family, 'injector.family');
  assertNonEmptyString(defectCode, 'injector.defectCode');
  assertFunction(apply, 'injector.apply');
  return Object.freeze({ id, family, defectCode, apply });
}

/**
 * A detector receives artifact text and returns an array of finding codes.
 */
export function defineDetector({ id, family, detect }) {
  assertNonEmptyString(id, 'detector.id');
  assertNonEmptyString(family, 'detector.family');
  assertFunction(detect, 'detector.detect');
  return Object.freeze({ id, family, detect });
}

function normalizeFindings(raw) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) {
    throw new TypeError('detector.detect must return an array of finding codes');
  }
  return raw.map((item) => {
    if (typeof item === 'string') return item;
    if (item && typeof item.code === 'string') return item.code;
    throw new TypeError('detector finding must be a string or {code:string}');
  });
}

/**
 * Run one injector against one detector on a clean artifact snapshot.
 * Returns a record with recall outcome and clean false-positive outcome.
 */
export function runInjectionCase({ injector, detector, cleanArtifact }) {
  if (!injector || typeof injector.apply !== 'function') {
    throw new TypeError('injector with apply() is required');
  }
  if (!detector || typeof detector.detect !== 'function') {
    throw new TypeError('detector with detect() is required');
  }
  assertNonEmptyString(cleanArtifact, 'cleanArtifact');

  const cleanFindings = normalizeFindings(detector.detect(cleanArtifact));
  const cleanFalsePositive = cleanFindings.includes(injector.defectCode);

  const injectedArtifact = injector.apply(cleanArtifact);
  assertNonEmptyString(injectedArtifact, 'injectedArtifact');
  if (injectedArtifact === cleanArtifact) {
    throw new Error(`injector ${injector.id} did not modify the artifact`);
  }

  const injectedFindings = normalizeFindings(detector.detect(injectedArtifact));
  const detected = injectedFindings.includes(injector.defectCode);

  return Object.freeze({
    injectorId: injector.id,
    detectorId: detector.id,
    family: injector.family,
    defectCode: injector.defectCode,
    detected,
    cleanFalsePositive,
    cleanFindings: Object.freeze(cleanFindings),
    injectedFindings: Object.freeze(injectedFindings),
    cleanHash: sha256(cleanArtifact),
    injectedHash: sha256(injectedArtifact),
  });
}

/**
 * Aggregate per-case records into recall and clean false-positive counts.
 */
export function summarizeCases(cases) {
  if (!Array.isArray(cases)) throw new TypeError('cases must be an array');
  const total = cases.length;
  let detected = 0;
  let cleanFalsePositives = 0;
  const byFamily = new Map();
  for (const c of cases) {
    if (c.detected) detected += 1;
    if (c.cleanFalsePositive) cleanFalsePositives += 1;
    const fam = byFamily.get(c.family) ?? { injected: 0, detected: 0, cleanFalsePositives: 0 };
    fam.injected += 1;
    if (c.detected) fam.detected += 1;
    if (c.cleanFalsePositive) fam.cleanFalsePositives += 1;
    byFamily.set(c.family, fam);
  }
  const families = {};
  for (const [fam, v] of byFamily) {
    families[fam] = Object.freeze({
      injected: v.injected,
      detected: v.detected,
      recall: v.injected === 0 ? null : v.detected / v.injected,
      cleanFalsePositives: v.cleanFalsePositives,
    });
  }
  return Object.freeze({
    total,
    detected,
    recall: total === 0 ? null : detected / total,
    cleanFalsePositives,
    families: Object.freeze(families),
  });
}

/**
 * Ablation channel: hand the same defect set to an external single-prompt
 * reviewer supplied by the caller. The plugin never calls a model itself.
 * Only defect metadata crosses the boundary; artifact text stays local.
 */
export function runAblation({ cases, reviewer }) {
  if (!Array.isArray(cases)) throw new TypeError('cases must be an array');
  assertFunction(reviewer, 'reviewer');
  const records = cases.map((c) => {
    const raw = reviewer({
      injectorId: c.injectorId,
      defectCode: c.defectCode,
      family: c.family,
      injectedHash: c.injectedHash,
    });
    const codes = normalizeFindings(raw);
    return Object.freeze({
      injectorId: c.injectorId,
      defectCode: c.defectCode,
      family: c.family,
      detected: codes.includes(c.defectCode),
    });
  });
  const detected = records.filter((r) => r.detected).length;
  return Object.freeze({
    total: records.length,
    detected,
    recall: records.length === 0 ? null : detected / records.length,
    records: Object.freeze(records),
  });
}

/**
 * Build a self-describing run package: per-component determinism class,
 * input/output content hashes, exact command description, and limitations.
 */
export function buildRunPackage({
  runId,
  command,
  components,
  inputs,
  outputs,
  limitations,
}) {
  assertNonEmptyString(runId, 'runId');
  assertNonEmptyString(command, 'command');
  if (!Array.isArray(components)) throw new TypeError('components must be an array');
  if (!Array.isArray(limitations)) throw new TypeError('limitations must be an array');
  const normalizedComponents = components.map((c) => {
    assertNonEmptyString(c.id, 'component.id');
    if (!DETERMINISM_CLASSES.has(c.determinismClass)) {
      throw new TypeError(
        `component ${c.id} determinismClass must be one of ${[...DETERMINISM_CLASSES].join(', ')}`,
      );
    }
    return Object.freeze({ id: c.id, determinismClass: c.determinismClass });
  });
  const inputHashes = {};
  for (const [k, v] of Object.entries(inputs ?? {})) {
    assertNonEmptyString(v, `inputs.${k}`);
    inputHashes[k] = sha256(v);
  }
  const outputHashes = {};
  for (const [k, v] of Object.entries(outputs ?? {})) {
    assertNonEmptyString(v, `outputs.${k}`);
    outputHashes[k] = sha256(v);
  }
  return Object.freeze({
    runId,
    command,
    components: Object.freeze(normalizedComponents),
    inputHashes: Object.freeze(inputHashes),
    outputHashes: Object.freeze(outputHashes),
    limitations: Object.freeze([...limitations]),
  });
}

/**
 * Execute a full seeded-defect suite over a clean artifact snapshot.
 * The snapshot is treated as immutable; injectors receive copies.
 */
export function runSeededDefectSuite({ cleanArtifact, injectors, detectors, reviewer, runId, command }) {
  assertNonEmptyString(cleanArtifact, 'cleanArtifact');
  if (!Array.isArray(injectors) || injectors.length === 0) {
    throw new TypeError('injectors must be a non-empty array');
  }
  if (!Array.isArray(detectors) || detectors.length === 0) {
    throw new TypeError('detectors must be a non-empty array');
  }
  const cases = [];
  for (const injector of injectors) {
    const detector = detectors.find((d) => d.family === injector.family);
    if (!detector) {
      throw new Error(`no detector registered for family ${injector.family}`);
    }
    cases.push(runInjectionCase({ injector, detector, cleanArtifact }));
  }
  const summary = summarizeCases(cases);
  const ablation = reviewer ? runAblation({ cases, reviewer }) : null;
  const pkg = buildRunPackage({
    runId: runId ?? `run-${sha256(cleanArtifact).slice(0, 12)}`,
    command: command ?? 'runSeededDefectSuite',
    components: [
      ...injectors.map((i) => ({ id: `injector:${i.id}`, determinismClass: 'deterministic' })),
      ...detectors.map((d) => ({ id: `detector:${d.id}`, determinismClass: 'deterministic' })),
      ...(reviewer ? [{ id: 'ablation:single-prompt-reviewer', determinismClass: 'prose-probe' }] : []),
    ],
    inputs: { cleanArtifact },
    outputs: {
      summary: JSON.stringify(summary),
      ...(ablation ? { ablation: JSON.stringify(ablation) } : {}),
    },
    limitations: [
      'Fault injection has no defined defect prevalence; recall and clean false-positive counts are reported, not precision.',
      'The ablation uses one reviewer, one prompt, one date; it is not a universal model-superiority claim.',
      'Human-adjudicated labels are not produced by this plugin.',
    ],
  });
  return Object.freeze({ cases: Object.freeze(cases), summary, ablation, runPackage: pkg });
}

/**
 * DSH plugin apply: register an evaluation service and observe real session
 * events to record gate outcomes. The native Agent loop and turn lifecycle stay
 * untouched; this is an evaluation-feedback extension only.
 */
export function apply(ctx, config = {}) {
  const observations = [];
  const service = {
    runSeededDefectSuite,
    runInjectionCase,
    summarizeCases,
    runAblation,
    buildRunPackage,
    observations() {
      return observations.slice();
    },
    record(entry) {
      if (!entry || typeof entry !== 'object') {
        throw new TypeError('record() requires an entry object');
      }
      observations.push(Object.freeze({ ...entry, at: Date.now() }));
      return observations.length;
    },
  };
  ctx.provide(SERVICE_KEY, service);

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!event || typeof event.type !== 'string') return;
      if (event.type !== 'step/end' && event.type !== 'turn/end') return;
      const payload = eventPayload(event);
      observations.push(
        Object.freeze({
          kind: 'session-event',
          sessionId: session?.id ?? null,
          type: event.type,
          turn: typeof payload.turn === 'number' ? payload.turn : null,
          step: typeof payload.step === 'number' ? payload.step : null,
          seq: typeof event.seq === 'number' ? event.seq : null,
          at: Date.now(),
        }),
      );
    });
  }

  return service;
}