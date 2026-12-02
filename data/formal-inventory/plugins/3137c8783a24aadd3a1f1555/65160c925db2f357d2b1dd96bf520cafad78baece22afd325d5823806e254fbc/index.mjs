// LOCKED: false
// LOCKED: false
/**
 * med-integrity-gate-orchestrator
 *
 * Deterministic integrity-gate orchestration, registered as an extension
 * service (it does not replace AgentFactory):
 *   - a request is routed to one registered skill, or a chain of skills is run
 *     as a multi-stage pipeline (end-to-end mode runs the whole chain);
 *   - skills exchange explicit on-disk artifacts only;
 *   - before every transition the stage gate runs on the artifact bytes on
 *     disk; a passing gate advances, a failing gate halts the pipeline before
 *     any downstream skill runs and yields a localized, re-runnable report;
 *   - the last real run is materialized into the host system prompt.
 *
 * Every host service read in apply() is declared in `inject`, otherwise the
 * host refuses the plugin before it can provide the service.
 */
import { readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

const PLUGIN_NAME = 'med-integrity-gate-orchestrator';
const SERVICE_KEY = 'medIntegrityGateOrchestrator';
const PROMPT_SECTION = 'med-integrity-gate-orchestrator/status';
const ARTIFACT_DIR_NAME = '.med-integrity-artifacts';

// ---------------------------------------------------------------------------
// Pure logic (no I/O) — independently testable
// ---------------------------------------------------------------------------

/**
 * Normalize a gate result into a canonical shape.
 * Accepts: undefined/null (treated as pass with no diagnostics),
 * boolean, {ok, diagnostics}, {pass, diagnostics}, {status:'pass'|'fail'}.
 * Throws on unrecognized shapes so a malformed gate cannot silently pass.
 */
export function normalizeGateResult(raw) {
  if (raw === undefined || raw === null) {
    return { ok: true, diagnostics: [] };
  }
  if (typeof raw === 'boolean') {
    return { ok: raw, diagnostics: [] };
  }
  if (typeof raw === 'object') {
    let ok;
    if (typeof raw.ok === 'boolean') ok = raw.ok;
    else if (typeof raw.pass === 'boolean') ok = raw.pass;
    else if (raw.status === 'pass') ok = true;
    else if (raw.status === 'fail') ok = false;
    else throw new TypeError('gate result object must expose ok/pass/status');
    const diagnostics = Array.isArray(raw.diagnostics) ? raw.diagnostics.map(normalizeDiagnostic) : [];
    return { ok, diagnostics };
  }
  throw new TypeError('unrecognized gate result: ' + typeof raw);
}

/**
 * Normalize a single diagnostic into {code, message, location?}.
 * A diagnostic without a code is rejected: the paper's contract is that every
 * flag is a re-runnable, localized diagnostic, so an anonymous flag is invalid.
 */
export function normalizeDiagnostic(d) {
  if (typeof d === 'string') {
    if (d.trim() === '') throw new TypeError('diagnostic string must be non-empty');
    return { code: 'UNSPECIFIED', message: d };
  }
  if (d && typeof d === 'object') {
    const code = typeof d.code === 'string' && d.code.trim() !== '' ? d.code : null;
    if (!code) throw new TypeError('diagnostic requires a non-empty code');
    const message = typeof d.message === 'string' ? d.message : '';
    const out = { code, message };
    if (typeof d.location === 'string' && d.location !== '') out.location = d.location;
    return out;
  }
  throw new TypeError('diagnostic must be a string or object');
}

/**
 * Validate a pipeline definition. Returns {ok, errors}.
 * A pipeline is an ordered array of stages; each stage has a name, a skill
 * descriptor (with an id), and an optional gate descriptor (with an id).
 * Stage names must be unique; the pipeline must be non-empty.
 */
export function validatePipeline(pipeline) {
  const errors = [];
  if (!Array.isArray(pipeline)) {
    return { ok: false, errors: ['pipeline must be an array of stages'] };
  }
  if (pipeline.length === 0) {
    return { ok: false, errors: ['pipeline must contain at least one stage'] };
  }
  const seen = new Set();
  pipeline.forEach((stage, i) => {
    if (!stage || typeof stage !== 'object') {
      errors.push(`stage[${i}] must be an object`);
      return;
    }
    if (typeof stage.name !== 'string' || stage.name.trim() === '') {
      errors.push(`stage[${i}] requires a non-empty name`);
    } else if (seen.has(stage.name)) {
      errors.push(`stage[${i}] duplicate name: ${stage.name}`);
    } else {
      seen.add(stage.name);
    }
    if (!stage.skill || typeof stage.skill !== 'object' || typeof stage.skill.id !== 'string' || stage.skill.id.trim() === '') {
      errors.push(`stage[${i}] requires skill.id`);
    }
    if (stage.gate !== undefined && stage.gate !== null) {
      if (typeof stage.gate !== 'object' || typeof stage.gate.id !== 'string' || stage.gate.id.trim() === '') {
        errors.push(`stage[${i}] gate must be an object with a non-empty id`);
      }
    }
  });
  return { ok: errors.length === 0, errors };
}

/**
 * Classify a request against a routing table.
 * routing: [{skillId, keywords:[...]}]. Returns the first skill whose keyword
 * appears (case-insensitive substring) in the request text, or null.
 * Deterministic: ties resolved by table order.
 */
export function classifyRequest(requestText, routing) {
  if (typeof requestText !== 'string') throw new TypeError('requestText must be a string');
  if (!Array.isArray(routing)) throw new TypeError('routing must be an array');
  const hay = requestText.toLowerCase();
  for (const entry of routing) {
    if (!entry || typeof entry.skillId !== 'string') continue;
    const kws = Array.isArray(entry.keywords) ? entry.keywords : [];
    for (const kw of kws) {
      if (typeof kw !== 'string' || kw === '') continue;
      if (hay.includes(kw.toLowerCase())) return entry.skillId;
    }
  }
  return null;
}

/**
 * Compute a content hash for an artifact payload (string or Buffer).
 * Used to record which artifact version a gate verdict applies to.
 */
export function hashArtifact(payload) {
  const h = createHash('sha256');
  if (typeof payload === 'string') h.update(payload, 'utf8');
  else if (Buffer.isBuffer(payload)) h.update(payload);
  else throw new TypeError('artifact payload must be string or Buffer');
  return h.digest('hex');
}

/**
 * Decide the next action given a gate verdict.
 * Returns 'advance' when the gate passed, 'halt' when it failed.
 * A failed gate always halts: the paper's halt-on-failure rule is not
 * configurable per stage.
 */
export function decideTransition(gateResult) {
  const norm = normalizeGateResult(gateResult);
  return norm.ok ? 'advance' : 'halt';
}

/**
 * Build a re-runnable diagnostic report for a halted pipeline.
 * The report names the stage, the gate, the artifact hash, and every
 * diagnostic, so a reader can re-execute the same gate on the same artifact.
 */
export function buildHaltReport({ stageName, gateId, artifactPath, artifactHash, diagnostics }) {
  if (typeof stageName !== 'string' || stageName === '') throw new TypeError('stageName required');
  if (typeof gateId !== 'string' || gateId === '') throw new TypeError('gateId required');
  const diags = Array.isArray(diagnostics) ? diagnostics.map(normalizeDiagnostic) : [];
  return {
    status: 'halted',
    stage: stageName,
    gate: gateId,
    artifactPath: artifactPath ?? null,
    artifactHash: artifactHash ?? null,
    diagnostics: diags,
    rerun: { gateId, artifactPath: artifactPath ?? null },
  };
}

/**
 * Summarize a completed run: which stages advanced, which halted, and the
 * final status. Pure function over a list of stage records.
 */
export function summarizeRun(stageRecords) {
  if (!Array.isArray(stageRecords)) throw new TypeError('stageRecords must be an array');
  const advanced = [];
  let halted = null;
  for (const rec of stageRecords) {
    if (!rec || typeof rec.stage !== 'string') throw new TypeError('stage record requires stage name');
    if (rec.status === 'advanced') advanced.push(rec.stage);
    else if (rec.status === 'halted') { halted = rec.stage; break; }
    else throw new TypeError('stage record status must be advanced|halted');
  }
  return {
    status: halted ? 'halted' : 'completed',
    advanced,
    haltedAt: halted,
    stageCount: stageRecords.length,
  };
}

/**
 * Render the model-visible status of the last real run.
 * Shared by the registered prompt section and by the tests, so the text the
 * model sees is the same materialization the tests assert on.
 */
export function renderStatusText(last) {
  if (!last || !last.summary) return 'Integrity-gate orchestrator: no pipeline run yet.';
  const summary = last.summary;
  if (summary.status === 'halted') {
    const report = last.report || {};
    const codes = (report.diagnostics || []).map(d => d && d.code).filter(Boolean).join(', ');
    return `Integrity-gate orchestrator: last run HALTED at stage "${summary.haltedAt}" (gate ${report.gate}); diagnostics: ${codes || 'none'}. Downstream stages were not executed.`;
  }
  return `Integrity-gate orchestrator: last run completed ${summary.advanced.length} stage(s) with all gates passing.`;
}

/**
 * Default routing table for the MedSci Skills families named in the paper:
 * citation/reference integrity, statistical analysis, reporting compliance,
 * manuscript drafting, and pre-submission review. Callers may replace it with
 * config.routing or extend it at runtime through registerRoute().
 */
export const DEFAULT_ROUTING = Object.freeze([
  Object.freeze({ skillId: 'verify-refs', keywords: Object.freeze(['citation', 'doi', 'pubmed', 'crossref', 'reference audit']) }),
  Object.freeze({ skillId: 'analyze-stats', keywords: Object.freeze(['statistical', 'regression', 'p-value', 'analysis script']) }),
  Object.freeze({ skillId: 'check-reporting', keywords: Object.freeze(['strobe', 'stard', 'prisma', 'reporting guideline', 'checklist']) }),
  Object.freeze({ skillId: 'draft-manuscript', keywords: Object.freeze(['draft manuscript', 'write the manuscript']) }),
  Object.freeze({ skillId: 'self-review', keywords: Object.freeze(['self-review', 'pre-submission']) }),
]);

/** Validate one routing entry; returns null when it cannot be used. */
export function normalizeRouteEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.skillId !== 'string' || entry.skillId.trim() === '') return null;
  if (!Array.isArray(entry.keywords)) return null;
  const keywords = entry.keywords.filter(k => typeof k === 'string' && k !== '');
  if (keywords.length === 0) return null;
  return { skillId: entry.skillId, keywords: keywords.slice() };
}

export const name = PLUGIN_NAME;
// `systemPrompt` is read in apply() to contribute the status section, so it
// must be injected; `agents` is declared for the orchestration role.
export const inject = ['agents', 'systemPrompt'];
export { PROMPT_SECTION, SERVICE_KEY, ARTIFACT_DIR_NAME };

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  const settings = config && typeof config === 'object' ? config : {};
  const workspaceRoot = settings.workspaceRoot || process.cwd();
  const configuredArtifactDir = typeof settings.artifactDir === 'string' && settings.artifactDir !== ''
    ? settings.artifactDir
    : null;

  // Routing is observable state: the live table is exposed as service.routing,
  // readable through getRouting(), and extensible through registerRoute().
  let routing = [];
  if (Array.isArray(settings.routing) && settings.routing.length > 0) {
    routing = settings.routing.map(normalizeRouteEntry).filter(Boolean);
  }
  if (routing.length === 0) {
    routing = DEFAULT_ROUTING.map(entry => ({ skillId: entry.skillId, keywords: entry.keywords.slice() }));
  }
  const skills = Object.create(null);
  const gates = Object.create(null);
  const runLog = [];

  // Relative artifact paths the orchestrator itself wrote during skill
  // execution in earlier runs. A new run starts from a clean slate for those
  // outputs, so a stale downstream artifact from an earlier run can never be
  // mistaken for this run's product; artifacts materialized by the caller or
  // by a tool are never touched.
  const runOutputs = new Set();

  function artifactDir() {
    return configuredArtifactDir
      ? path.resolve(configuredArtifactDir)
      : path.join(workspaceRoot, ARTIFACT_DIR_NAME);
  }

  async function ensureArtifactDir() {
    await mkdir(artifactDir(), { recursive: true });
  }

  function resolveArtifact(relPath) {
    if (typeof relPath !== 'string' || relPath === '') {
      throw new TypeError('artifact path must be a non-empty string');
    }
    const root = artifactDir();
    const abs = path.resolve(root, relPath);
    const rel = path.relative(root, abs);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('artifact path escapes artifact directory: ' + relPath);
    }
    return { root, abs, rel };
  }

  async function readArtifact(relPath) {
    const { abs, rel, root } = resolveArtifact(relPath);
    const buf = await readFile(abs);
    return { rel, abs, root, text: buf.toString('utf8'), hash: hashArtifact(buf) };
  }

  async function writeArtifact(relPath, text) {
    const { abs, rel, root } = resolveArtifact(relPath);
    await mkdir(path.dirname(abs), { recursive: true });
    const payload = String(text);
    await writeFile(abs, payload, 'utf8');
    return { rel, abs, root, hash: hashArtifact(payload) };
  }

  function registerSkill(id, impl) {
    if (typeof id !== 'string' || id === '') throw new TypeError('skill id required');
    if (!impl || typeof impl.run !== 'function') throw new TypeError('skill requires run()');
    skills[id] = impl;
    return () => { delete skills[id]; };
  }

  function registerGate(id, impl) {
    if (typeof id !== 'string' || id === '') throw new TypeError('gate id required');
    if (!impl || typeof impl.check !== 'function') throw new TypeError('gate requires check()');
    gates[id] = impl;
    return () => { delete gates[id]; };
  }

  function getRouting() {
    return routing.map(entry => ({ skillId: entry.skillId, keywords: entry.keywords.slice() }));
  }

  function registerRoute(spec, maybeKeywords) {
    const raw = typeof spec === 'string' ? { skillId: spec, keywords: maybeKeywords } : spec;
    const entry = normalizeRouteEntry(raw);
    if (!entry) {
      throw new TypeError('route requires {skillId, keywords[]} with at least one keyword');
    }
    routing.push(entry);
    return { skillId: entry.skillId, keywords: entry.keywords.slice() };
  }

  /**
   * Run one gate over the real on-disk artifact. The verdict is always derived
   * from the bytes currently on disk; no verdict is cached between runs.
   */
  async function runGate(gateId, stageName, artifactPath) {
    const gate = gates[gateId];
    if (!gate || typeof gate.check !== 'function') {
      throw new Error(`gate not registered: ${gateId}`);
    }
    let artifact = null;
    if (artifactPath) {
      try {
        artifact = await readArtifact(artifactPath);
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
          return {
            ok: false,
            stage: stageName,
            gate: gateId,
            artifactPath,
            diagnostics: [{ code: 'ARTIFACT_MISSING', message: String(err && err.message || err), location: artifactPath }],
            artifactHash: null,
            rerun: { gateId, artifactPath },
          };
        }
        throw err;
      }
    }
    const raw = await gate.check({ stageName, artifact, artifactPath, workspaceRoot, artifactDir: artifactDir() });
    const norm = normalizeGateResult(raw);
    return {
      ok: norm.ok,
      stage: stageName,
      gate: gateId,
      artifactPath: artifactPath ?? null,
      diagnostics: norm.diagnostics,
      artifactHash: artifact ? artifact.hash : null,
      rerun: { gateId, artifactPath: artifactPath ?? null },
    };
  }

  async function resetRunArtifacts() {
    const stale = Array.from(runOutputs);
    runOutputs.clear();
    for (const rel of stale) {
      if (typeof rel !== 'string' || rel === '') continue;
      try {
        await unlink(resolveArtifact(rel).abs);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
    }
  }

  async function runSkill(skillId, input, stage) {
    const skill = skills[skillId];
    if (!skill || typeof skill.run !== 'function') {
      throw new Error(`skill not registered: ${skillId}`);
    }
    return skill.run(input, { stage: stage ? stage.name : null, skillId, artifactDir: artifactDir() });
  }

  /**
   * Run a pipeline. Each skill writes an explicit on-disk artifact; the stage
   * gate runs at every transition. A failing gate halts the run before the next
   * skill executes and returns the report with re-run coordinates.
   */
  async function runPipeline(pipeline, initialInput, options = {}) {
    const v = validatePipeline(pipeline);
    if (!v.ok) throw new Error('invalid pipeline: ' + v.errors.join('; '));
    await ensureArtifactDir();
    if (options.cleanArtifacts !== false) await resetRunArtifacts();

    const records = [];
    let input = initialInput;
    for (const stage of pipeline) {
      const skillOut = await runSkill(stage.skill.id, input, stage);
      const artifactPath = skillOut && skillOut.artifactPath ? skillOut.artifactPath : null;
      let artifactHash = null;
      if (artifactPath && typeof skillOut.text === 'string') {
        const written = await writeArtifact(artifactPath, skillOut.text);
        artifactHash = written.hash;
        runOutputs.add(written.rel);
      }
      records.push({ stage: stage.name, status: 'running', artifactPath, artifactHash });
      if (stage.gate) {
        const verdict = await runGate(stage.gate.id, stage.name, artifactPath);
        if (decideTransition(verdict) === 'halt') {
          const report = buildHaltReport({
            stageName: stage.name,
            gateId: stage.gate.id,
            artifactPath,
            artifactHash: verdict.artifactHash,
            diagnostics: verdict.diagnostics,
          });
          records[records.length - 1] = { stage: stage.name, status: 'halted', artifactPath, report };
          const summary = summarizeRun(records);
          runLog.push({ pipeline: pipeline.map(s => s.name), summary, report });
          return { summary, report, records };
        }
      }
      records[records.length - 1] = { stage: stage.name, status: 'advanced', artifactPath, artifactHash };
      input = skillOut && skillOut.next !== undefined ? skillOut.next : input;
    }
    const summary = summarizeRun(records);
    runLog.push({ pipeline: pipeline.map(s => s.name), summary, report: null });
    return { summary, report: null, records };
  }

  /** End-to-end mode: run the whole chain with post-skill validation at each transition. */
  async function runEndToEnd(pipeline, initialInput) {
    return runPipeline(pipeline, initialInput);
  }

  async function route(requestText) {
    const skillId = classifyRequest(requestText, routing);
    if (!skillId) return { routed: null, reason: 'no matching skill' };
    return { routed: skillId };
  }

  const service = {
    name: PLUGIN_NAME,
    routing,
    route,
    runPipeline,
    runEndToEnd,
    runGate,
    readArtifact,
    writeArtifact,
    getRouting,
    registerRoute,
    getRunLog: () => runLog.slice(),
    getSkillIds: () => Object.keys(skills),
    getGateIds: () => Object.keys(gates),
    get artifactDir() {
      return artifactDir();
    },
    registerSkill,
    registerGate,
  };

  ctx.provide(SERVICE_KEY, service);

  // The last real run is materialized into the host system prompt: the halted
  // stage and diagnostic code, or the completed stage count.
  ctx.systemPrompt.section({
    name: PROMPT_SECTION,
    order: 900,
    text: () => renderStatusText(runLog[runLog.length - 1]),
  });

  return service;
}