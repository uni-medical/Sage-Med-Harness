// LOCKED: false
// LOCKED: false
import { promises as fs, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

export const name = 'biomaster-check-agent';
export const inject = ['systemPrompt'];

const SERVICE_KEY = 'biomasterCheckAgent';
const SECTION_NAME = 'biomaster-check-agent:last-report';
const CONTEXT_NAME = 'biomaster-check-agent:workflow-state';

export const DIFF_KINDS = Object.freeze({
  MISSING: 'missing',
  EMPTY: 'empty',
  NAME_MISMATCH: 'name-mismatch',
  FORMAT_MISMATCH: 'format-mismatch',
  NOT_A_FILE: 'not-a-file',
});

const PLAN_UPDATE_KINDS = new Set([
  DIFF_KINDS.NAME_MISMATCH,
  DIFF_KINDS.FORMAT_MISMATCH,
  DIFF_KINDS.MISSING,
  DIFF_KINDS.NOT_A_FILE,
]);

const NO_REPORT_TEXT = 'BioMaster check agent: no step verified yet.';

function normalizeExt(ext) {
  if (typeof ext !== 'string') return null;
  const trimmed = ext.trim().toLowerCase();
  if (trimmed === '') return null;
  return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
}

function normalizeExpectedFile(spec, index) {
  if (typeof spec === 'string') {
    const trimmed = spec.trim();
    if (trimmed === '') {
      throw new TypeError(`expectedFiles[${index}] must be a non-empty string`);
    }
    return { name: trimmed, extensions: null, allowEmpty: false };
  }
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new TypeError(`expectedFiles[${index}] must be a string or object`);
  }
  const fileName = spec.name ?? spec.filename ?? spec.path;
  if (typeof fileName !== 'string' || fileName.trim() === '') {
    throw new TypeError(`expectedFiles[${index}] requires a non-empty name`);
  }
  let extensions = null;
  if (spec.extensions !== undefined && spec.extensions !== null) {
    if (!Array.isArray(spec.extensions) || spec.extensions.length === 0) {
      throw new TypeError(`expectedFiles[${index}].extensions must be a non-empty array`);
    }
    extensions = spec.extensions.map((e, i) => {
      const normalized = normalizeExt(e);
      if (normalized === null) {
        throw new TypeError(`expectedFiles[${index}].extensions[${i}] must be a non-empty string`);
      }
      return normalized;
    });
  }
  return {
    name: fileName.trim(),
    extensions,
    allowEmpty: spec.allowEmpty === true,
  };
}

function normalizeExpectation(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('expectation must be an object');
  }
  const step = input.step;
  if (!Number.isInteger(step) || step < 0) {
    throw new TypeError('expectation.step must be a non-negative integer');
  }
  const outputDir = input.outputDir;
  if (typeof outputDir !== 'string' || outputDir.trim() === '') {
    throw new TypeError('expectation.outputDir must be a non-empty string');
  }
  const rawFiles = input.expectedFiles;
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    throw new TypeError('expectation.expectedFiles must be a non-empty array');
  }
  const expectedFiles = rawFiles.map(normalizeExpectedFile);
  return {
    step,
    outputDir: outputDir.trim(),
    expectedFiles,
    description: typeof input.description === 'string' ? input.description : '',
  };
}

function extOf(fileName) {
  const base = path.basename(fileName);
  const idx = base.lastIndexOf('.');
  if (idx <= 0) return '';
  return base.slice(idx).toLowerCase();
}

function baseNameOf(fileName) {
  return path.basename(fileName);
}

/**
 * Locate the produced file for one expectation. An exact name match wins; a
 * case-insensitive candidate is still returned so the naming deviation can be
 * reported as a name-mismatch instead of being silently accepted or reported
 * as missing.
 */
function findListingEntry(entryName, listing) {
  const expectedBase = baseNameOf(entryName);
  const exact = listing.find((item) => baseNameOf(item.name) === expectedBase);
  if (exact) return exact;
  const folded = expectedBase.toLowerCase();
  return listing.find((item) => baseNameOf(item.name).toLowerCase() === folded) ?? null;
}

function evaluateFileEntry(entry, listing) {
  const diffs = [];
  const expectedBase = baseNameOf(entry.name);
  const match = findListingEntry(entry.name, listing);
  if (!match) {
    diffs.push({
      kind: DIFF_KINDS.MISSING,
      expected: expectedBase,
      detail: `expected output file ${expectedBase} not found in output directory`,
    });
    return { file: expectedBase, ok: false, diffs, size: null };
  }
  if (!match.isFile) {
    diffs.push({
      kind: DIFF_KINDS.NOT_A_FILE,
      expected: expectedBase,
      actual: match.name,
      detail: `${match.name} exists but is not a regular file`,
    });
    return { file: expectedBase, ok: false, diffs, size: match.size };
  }
  if (!entry.allowEmpty && match.size === 0) {
    diffs.push({
      kind: DIFF_KINDS.EMPTY,
      expected: expectedBase,
      actual: match.name,
      detail: `${match.name} is empty (0 bytes)`,
    });
  }
  if (baseNameOf(match.name) !== expectedBase) {
    diffs.push({
      kind: DIFF_KINDS.NAME_MISMATCH,
      expected: expectedBase,
      actual: match.name,
      detail: `expected file name ${expectedBase} but found ${match.name}`,
    });
  }
  if (entry.extensions) {
    const actualExt = extOf(match.name);
    if (!entry.extensions.includes(actualExt)) {
      diffs.push({
        kind: DIFF_KINDS.FORMAT_MISMATCH,
        expected: entry.extensions.join('|'),
        actual: actualExt || '(none)',
        detail: `expected extension ${entry.extensions.join(' or ')} but found ${actualExt || '(none)'}`,
      });
    }
  }
  return { file: expectedBase, ok: diffs.length === 0, diffs, size: match.size };
}

export function evaluateStepOutputs(expectation, listing) {
  const normalized = normalizeExpectation(expectation);
  if (!Array.isArray(listing)) {
    throw new TypeError('listing must be an array of directory entries');
  }
  const entries = listing.map((item, i) => {
    if (item === null || typeof item !== 'object') {
      throw new TypeError(`listing[${i}] must be an object`);
    }
    if (typeof item.name !== 'string' || item.name === '') {
      throw new TypeError(`listing[${i}].name must be a non-empty string`);
    }
    const size = item.size;
    if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
      throw new TypeError(`listing[${i}].size must be a non-negative finite number`);
    }
    return { name: item.name, size, isFile: item.isFile !== false };
  });
  const files = normalized.expectedFiles.map((entry) => evaluateFileEntry(entry, entries));
  const diffs = files.flatMap((file) => file.diffs);
  const ok = diffs.length === 0;
  const needsPlanUpdate = diffs.some((diff) => PLAN_UPDATE_KINDS.has(diff.kind));
  return {
    step: normalized.step,
    ok,
    status: ok ? 'pass' : 'fail',
    files,
    diffs,
    needsPlanUpdate,
    checkedAt: null,
  };
}

export function summarizeFeedback(report) {
  if (report === null || typeof report !== 'object') {
    throw new TypeError('report must be an object');
  }
  if (report.ok === true) {
    return `step ${report.step}: all expected outputs verified`;
  }
  const lines = [`step ${report.step}: verification failed`];
  for (const diff of report.diffs ?? []) {
    lines.push(`- [${diff.kind}] ${diff.detail}`);
  }
  if (report.needsPlanUpdate) {
    lines.push('action: update downstream plan to match actual outputs, then retry this step');
  } else {
    lines.push('action: send diffs to debug agent and retry this step');
  }
  return lines.join('\n');
}

export function aggregateWorkflowReport(reports) {
  if (!Array.isArray(reports)) {
    throw new TypeError('reports must be an array');
  }
  const steps = reports.map((report, i) => {
    if (report === null || typeof report !== 'object' || !Number.isInteger(report.step)) {
      throw new TypeError(`reports[${i}] must be a step report object`);
    }
    return report;
  });
  const failed = steps.filter((report) => report.ok !== true);
  const planUpdates = steps.filter((report) => report.needsPlanUpdate === true);
  return {
    totalSteps: steps.length,
    passedSteps: steps.length - failed.length,
    failedSteps: failed.map((report) => report.step),
    planUpdateSteps: planUpdates.map((report) => report.step),
    ok: failed.length === 0,
  };
}

/**
 * Synchronous listing so a step/end event publishes its report before the agent
 * loop assembles the next model request. The service stays `async` so callers
 * keep the awaited/rejected contract.
 */
function listDirectory(dir) {
  const entries = [];
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, dirent.name);
    let isFile = false;
    let size = 0;
    try {
      const stat = statSync(full);
      isFile = stat.isFile();
      size = isFile ? stat.size : 0;
    } catch {
      isFile = false;
      size = 0;
    }
    entries.push({ name: dirent.name, size, isFile });
  }
  return entries;
}

function stepOfEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const payload = event.data ?? event.payload;
  if (payload === null || typeof payload !== 'object') return null;
  const step = payload.step;
  return Number.isInteger(step) ? step : null;
}

function createService(ctx) {
  const expectations = new Map();
  const reports = new Map();
  let lastReport = null;
  let lastFeedback = '';

  const service = {
    recordExpectation(input) {
      const normalized = normalizeExpectation(input);
      expectations.set(normalized.step, normalized);
      return { step: normalized.step, expectedFiles: normalized.expectedFiles.length };
    },
    getExpectation(step) {
      const found = expectations.get(step);
      return found ? { ...found } : null;
    },
    async evaluateStep(step) {
      const expectation = expectations.get(step);
      if (!expectation) {
        throw new Error(`no expectation recorded for step ${step}`);
      }
      let report;
      try {
        report = evaluateStepOutputs(expectation, listDirectory(expectation.outputDir));
      } catch (err) {
        report = {
          step,
          ok: false,
          status: 'fail',
          files: [],
          diffs: [
            {
              kind: DIFF_KINDS.MISSING,
              expected: expectation.outputDir,
              detail: `output directory ${expectation.outputDir} is not readable: ${err.code ?? err.message}`,
            },
          ],
          needsPlanUpdate: true,
          checkedAt: null,
        };
      }
      report.checkedAt = new Date().toISOString();
      reports.set(step, report);
      lastReport = report;
      lastFeedback = summarizeFeedback(report);
      return { ...report };
    },
    getStepReport(step) {
      const found = reports.get(step);
      return found ? { ...found } : null;
    },
    getWorkflowReport() {
      return aggregateWorkflowReport([...reports.values()]);
    },
    getLastFeedback() {
      return lastFeedback;
    },
    summarizeFeedback(report) {
      return summarizeFeedback(report ?? lastReport);
    },
    reset() {
      expectations.clear();
      reports.clear();
      lastReport = null;
      lastFeedback = '';
    },
  };
  return service;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (config !== null && typeof config !== 'object') {
    throw new TypeError('config must be an object');
  }
  const service = createService(ctx);
  ctx.provide(SERVICE_KEY, service);

  // Registered once with state-reading text: the prompt follows the service
  // state without re-registering names (duplicate names throw) and without
  // depending on the caller to refresh the section.
  if (typeof ctx.systemPrompt?.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 900,
      text: () => serviceSectionText(service),
    });
  }
  if (typeof ctx.systemPrompt?.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 900,
      text: () => serviceContextText(service),
    });
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!event || typeof event !== 'object') return;
      if (event.type !== 'step/end') return;
      const step = stepOfEvent(event);
      if (step === null) return;
      if (!service.getExpectation(step)) return;
      // evaluateStep publishes the report synchronously before returning, so the
      // next model request in this turn already reads the fresh feedback.
      Promise.resolve(service.evaluateStep(step)).catch(() => {});
    });
  }

  return service;
}

// Prompt text helpers read the live service state.
function serviceSectionText(service) {
  const report = service.getLastFeedback();
  const lines = [
    'BioMaster check agent gates every finished Plan step against the filesystem: each declared output must exist, be non-empty, keep the planned file name, and match the expected extension. Deviations are classified as missing, empty, name-mismatch or format-mismatch; missing/name/format deviations also require updating the downstream plan.',
  ];
  if (report) {
    lines.push('latest verification:');
    lines.push(report);
  } else {
    lines.push(NO_REPORT_TEXT);
  }
  return lines.join('\n');
}

function serviceContextText(service) {
  const workflow = service.getWorkflowReport();
  if (workflow.totalSteps === 0) return 'BioMaster check agent workflow state: no step verified yet.';
  const lines = [
    `BioMaster check agent workflow state: ${workflow.passedSteps}/${workflow.totalSteps} steps verified` +
      (workflow.ok ? '; all recorded steps match the Plan.' : `; failed steps: ${workflow.failedSteps.join(', ')}.`),
  ];
  if (workflow.planUpdateSteps.length > 0) {
    lines.push(`plan update required for steps: ${workflow.planUpdateSteps.join(', ')}.`);
  }
  for (const step of workflow.failedSteps) {
    const report = service.getStepReport(step);
    if (!report) continue;
    const kinds = [...new Set((report.diffs ?? []).map((diff) => diff.kind))];
    const details = (report.diffs ?? []).map((diff) => diff.detail).join('; ');
    lines.push(`- step ${step}: ${kinds.join(', ')}${details ? ` (${details})` : ''}`);
  }
  return lines.join('\n');
}

export default { name, inject, apply };