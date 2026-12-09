// LOCKED: false
// LOCKED: false
import { Buffer } from 'node:buffer';

export const name = 'perturbo-action-memory';

export const inject = ['systemPrompt'];

const PREFIX = 'perturboActionMemory';
const SECTION_NAME = `${PREFIX}.roundLog`;
const CONTEXT_NAME = `${PREFIX}.roundState`;

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function normalizeGeneList(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  const seen = new Set();
  for (const g of list) {
    if (!isNonEmptyString(g)) return null;
    const t = g.trim();
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

/**
 * Create an in-memory round-scoped action memory store.
 * Pure logic, no I/O.
 */
export function createActionMemory(options = {}) {
  const maxStepsPerRound = Number.isInteger(options.maxStepsPerRound) && options.maxStepsPerRound > 0
    ? options.maxStepsPerRound
    : 20;
  const maxRounds = Number.isInteger(options.maxRounds) && options.maxRounds > 0
    ? options.maxRounds
    : 10;

  const state = {
    phenotype: null,
    adgs: [],
    round: 0,
    steps: [],
    archive: [],
    finished: false,
  };

  function assertOpen() {
    if (state.finished) {
      throw new Error('action memory is finished; no further mutations allowed');
    }
  }

  function init(task) {
    if (!task || typeof task !== 'object') {
      throw new Error('init requires a task object');
    }
    if (!isNonEmptyString(task.phenotype)) {
      throw new Error('task.phenotype must be a non-empty string');
    }
    const adgs = normalizeGeneList(task.adgs);
    if (adgs === null) {
      throw new Error('task.adgs must be an array of non-empty strings');
    }
    if (adgs.length === 0) {
      throw new Error('task.adgs must contain at least one gene');
    }
    state.phenotype = task.phenotype.trim();
    state.adgs = adgs;
    state.round = 0;
    state.steps = [];
    state.archive = [];
    state.finished = false;
    return snapshot();
  }

  function record(action, result) {
    assertOpen();
    if (!isNonEmptyString(action)) {
      throw new Error('action must be a non-empty string');
    }
    if (result === undefined) {
      throw new Error('result is required');
    }
    if (state.steps.length >= maxStepsPerRound) {
      throw new Error(`step limit reached (${maxStepsPerRound}) for round ${state.round}`);
    }
    const entry = {
      round: state.round,
      step: state.steps.length,
      action: action.trim(),
      result: typeof result === 'string' ? result : JSON.stringify(result),
    };
    state.steps.push(entry);
    return { ...entry };
  }

  function endRound() {
    assertOpen();
    if (state.round >= maxRounds) {
      throw new Error(`round limit reached (${maxRounds})`);
    }
    const archived = {
      round: state.round,
      steps: state.steps.map((s) => ({ ...s })),
    };
    state.archive.push(archived);
    state.round += 1;
    state.steps = [];
    return archived;
  }

  function finish() {
    state.finished = true;
    return snapshot();
  }

  function snapshot() {
    return {
      phenotype: state.phenotype,
      adgs: [...state.adgs],
      round: state.round,
      steps: state.steps.map((s) => ({ ...s })),
      archive: state.archive.map((a) => ({ round: a.round, steps: a.steps.map((s) => ({ ...s })) })),
      finished: state.finished,
    };
  }

  return { init, record, endRound, finish, snapshot, maxStepsPerRound, maxRounds };
}

/**
 * Render the memory snapshot into a prompt string.
 * Pure function: deterministic given the snapshot.
 */
export function renderMemoryPrompt(snap) {
  if (!snap || typeof snap !== 'object') {
    throw new Error('renderMemoryPrompt requires a snapshot object');
  }
  if (!isNonEmptyString(snap.phenotype)) {
    throw new Error('snapshot.phenotype must be a non-empty string');
  }
  const adgs = Array.isArray(snap.adgs) ? snap.adgs : [];
  const steps = Array.isArray(snap.steps) ? snap.steps : [];
  const archive = Array.isArray(snap.archive) ? snap.archive : [];

  const lines = [];
  lines.push(`Target phenotype: ${snap.phenotype}`);
  lines.push(`Associated descriptive genes (ADGs): ${adgs.join(', ')}`);
  lines.push(`Current round: ${snap.round}`);
  lines.push('');
  lines.push('Prior rounds (archived reasoning traces):');
  if (archive.length === 0) {
    lines.push('  (none)');
  } else {
    for (const r of archive) {
      lines.push(`  Round ${r.round}:`);
      if (!Array.isArray(r.steps) || r.steps.length === 0) {
        lines.push('    (no actions recorded)');
      } else {
        for (const s of r.steps) {
          lines.push(`    [step ${s.step}] action: ${s.action}`);
          lines.push(`      result: ${s.result}`);
        }
      }
    }
  }
  lines.push('');
  lines.push(`Current round action-result log (round ${snap.round}):`);
  if (steps.length === 0) {
    lines.push('  (no actions yet this round)');
  } else {
    for (const s of steps) {
      lines.push(`  [step ${s.step}] action: ${s.action}`);
      lines.push(`    result: ${s.result}`);
    }
  }
  return lines.join('\n');
}

/**
 * Compute a compact summary of action frequencies for interpretability.
 * Pure function.
 */
export function summarizeActions(snap) {
  if (!snap || typeof snap !== 'object') {
    throw new Error('summarizeActions requires a snapshot object');
  }
  const counts = new Map();
  const all = [];
  for (const r of Array.isArray(snap.archive) ? snap.archive : []) {
    for (const s of Array.isArray(r.steps) ? r.steps : []) all.push(s);
  }
  for (const s of Array.isArray(snap.steps) ? snap.steps : []) all.push(s);
  for (const s of all) {
    counts.set(s.action, (counts.get(s.action) || 0) + 1);
  }
  const out = {};
  for (const [k, v] of counts) out[k] = v;
  return { total: all.length, counts: out };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new Error('apply requires a DSH context');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new Error('apply requires ctx.systemPrompt.section (inject systemPrompt)');
  }

  const memory = createActionMemory({
    maxStepsPerRound: config.maxStepsPerRound,
    maxRounds: config.maxRounds,
  });

  const service = {
    init: (task) => memory.init(task),
    record: (action, result) => memory.record(action, result),
    endRound: () => memory.endRound(),
    finish: () => memory.finish(),
    snapshot: () => memory.snapshot(),
    render: () => renderMemoryPrompt(memory.snapshot()),
    summarize: () => summarizeActions(memory.snapshot()),
  };

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 40,
    text: () => {
      const snap = memory.snapshot();
      if (!snap.phenotype) {
        return 'Action memory: not initialized.';
      }
      return renderMemoryPrompt(snap);
    },
  });

  if (typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 40,
      text: () => {
        const snap = memory.snapshot();
        if (!snap.phenotype) return 'perturboActionMemory: uninitialized';
        return `perturboActionMemory round=${snap.round} steps=${snap.steps.length} archivedRounds=${snap.archive.length}`;
      },
    });
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}`, service);
  }

  return service;
}

export default { name, inject, apply };
