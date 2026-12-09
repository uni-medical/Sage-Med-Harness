// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'clh-pipeline-orchestrator';
export const inject = ['systemPrompt'];

const PREFIX = 'clhPipeline';
const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_TOP_TERMS = 10;
const DEFAULT_MAX_SNIPPETS = 64;
const DEFAULT_MAX_CANDIDATES = 256;

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function assertPositiveInt(value, label, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`${label} must be an integer in [${min}, ${max}], got ${String(value)}`);
  }
  return value;
}

function assertFunction(value, label) {
  if (typeof value !== 'function') {
    throw new TypeError(`${label} must be a function`);
  }
  return value;
}

/**
 * ICD chapter key for a code: the leading letter plus the first two digits when present.
 * e.g. 'A22.7' -> 'A22', 'T81.44' -> 'T81', 'I10' -> 'I10', 'Z00' -> 'Z00'.
 * Codes that do not match the expected shape fall back to their first character.
 */
export function chapterKeyOf(code) {
  if (!isNonEmptyString(code)) {
    throw new TypeError('code must be a non-empty string');
  }
  const trimmed = code.trim().toUpperCase();
  const match = /^([A-Z])(\d{2})/.exec(trimmed);
  if (match) return `${match[1]}${match[2]}`;
  const letter = /^([A-Z])/.exec(trimmed);
  if (letter) return letter[1];
  return trimmed.slice(0, 1);
}

/**
 * Group candidate codes by ICD chapter, preserving first-seen order inside each group
 * and first-seen order of groups. Duplicates are removed.
 */
export function groupByChapter(codes) {
  if (!Array.isArray(codes)) {
    throw new TypeError('codes must be an array');
  }
  const seen = new Set();
  const groups = new Map();
  for (const raw of codes) {
    if (!isNonEmptyString(raw)) continue;
    const code = raw.trim().toUpperCase();
    if (seen.has(code)) continue;
    seen.add(code);
    const key = chapterKeyOf(code);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(code);
  }
  return [...groups.entries()].map(([chapter, chapterCodes]) => ({ chapter, codes: chapterCodes }));
}

/**
 * Merge parallel stage outputs into a single ordered, de-duplicated code list.
 * Order: first appearance across the provided result arrays.
 */
export function mergeParallelResults(resultArrays) {
  if (!Array.isArray(resultArrays)) {
    throw new TypeError('resultArrays must be an array');
  }
  const seen = new Set();
  const merged = [];
  for (const arr of resultArrays) {
    if (!Array.isArray(arr)) continue;
    for (const raw of arr) {
      if (!isNonEmptyString(raw)) continue;
      const code = raw.trim().toUpperCase();
      if (seen.has(code)) continue;
      seen.add(code);
      merged.push(code);
    }
  }
  return merged;
}

/**
 * Verify that every extracted snippet is a verbatim substring of the note.
 * Returns { accepted, rejected } where rejected entries carry the offending snippet.
 * Non-verbatim snippets are classified as fabricated because they cannot be traced
 * back to the clinical note; empty snippets carry the reason 'empty'.
 */
export function verifyVerbatimSnippets(note, snippets) {
  if (typeof note !== 'string') {
    throw new TypeError('note must be a string');
  }
  if (!Array.isArray(snippets)) {
    throw new TypeError('snippets must be an array');
  }
  const accepted = [];
  const rejected = [];
  const seen = new Set();
  for (const raw of snippets) {
    if (!isNonEmptyString(raw)) {
      rejected.push({ snippet: raw, reason: 'empty' });
      continue;
    }
    const snippet = raw.trim();
    if (seen.has(snippet)) continue;
    seen.add(snippet);
    if (!note.includes(snippet)) {
      rejected.push({ snippet, reason: 'not-verbatim', classification: 'fabricated' });
      continue;
    }
    accepted.push(snippet);
  }
  return { accepted, rejected };
}

/**
 * Bounded-concurrency map. Preserves input order in the output array.
 * Rejects with the first error encountered after all in-flight tasks settle.
 */
export async function mapWithConcurrency(items, limit, worker) {
  if (!Array.isArray(items)) {
    throw new TypeError('items must be an array');
  }
  assertPositiveInt(limit, 'limit');
  assertFunction(worker, 'worker');
  const results = new Array(items.length);
  let cursor = 0;
  let firstError = null;
  const runners = new Array(Math.min(limit, items.length)).fill(null).map(async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        if (firstError === null) firstError = error;
        results[index] = undefined;
      }
    }
  });
  await Promise.all(runners);
  if (firstError !== null) throw firstError;
  return results;
}

/**
 * Deterministic ordering for the final code list: codes are ordered by the order in which
 * the reconciler returned them; ties keep reconciler order. Codes not returned by the
 * reconciler are appended in tentative order so nothing is silently dropped.
 */
export function orderFinalCodes(reconciled, tentative) {
  if (!Array.isArray(reconciled)) {
    throw new TypeError('reconciled must be an array');
  }
  if (!Array.isArray(tentative)) {
    throw new TypeError('tentative must be an array');
  }
  const ordered = [];
  const seen = new Set();
  for (const raw of reconciled) {
    if (!isNonEmptyString(raw)) continue;
    const code = raw.trim().toUpperCase();
    if (seen.has(code)) continue;
    seen.add(code);
    ordered.push(code);
  }
  for (const raw of tentative) {
    if (!isNonEmptyString(raw)) continue;
    const code = raw.trim().toUpperCase();
    if (seen.has(code)) continue;
    seen.add(code);
    ordered.push(code);
  }
  return ordered;
}

/**
 * Build the pipeline runner. All model work is delegated to injected stage functions.
 *
 * stages = {
 *   extractEvidence: async ({ note }) => string[],
 *   retrieveTerms: async ({ snippet, topK }) => Array<{ term: string, code?: string }>,
 *   navigateIndex: async ({ note, snippet, terms }) => { term: string, codes: string[] },
 *   validateTabular: async ({ note, chapter, guidelines, candidateCodes }) => string[],
 *   reconcile: async ({ note, instructionalNotes, tentativeCodes }) => string[],
 *   loadChapterGuidelines: async ({ chapter }) => string,
 *   loadInstructionalNotes: async ({ codes }) => string,
 * }
 */
export function createPipelineRunner(config = {}) {
  const maxConcurrency = assertPositiveInt(
    config.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY,
    'maxConcurrency',
    { min: 1, max: 64 },
  );
  const topTerms = assertPositiveInt(config.topTerms ?? DEFAULT_TOP_TERMS, 'topTerms', { min: 1, max: 100 });
  const maxSnippets = assertPositiveInt(config.maxSnippets ?? DEFAULT_MAX_SNIPPETS, 'maxSnippets', { min: 1, max: 4096 });
  const maxCandidates = assertPositiveInt(
    config.maxCandidates ?? DEFAULT_MAX_CANDIDATES,
    'maxCandidates',
    { min: 1, max: 65536 },
  );

  async function run({ note, stages, signal } = {}) {
    if (typeof note !== 'string' || note.trim().length === 0) {
      throw new TypeError('note must be a non-empty string');
    }
    if (!stages || typeof stages !== 'object') {
      throw new TypeError('stages must be an object');
    }
    const extractEvidence = assertFunction(stages.extractEvidence, 'stages.extractEvidence');
    const retrieveTerms = assertFunction(stages.retrieveTerms, 'stages.retrieveTerms');
    const navigateIndex = assertFunction(stages.navigateIndex, 'stages.navigateIndex');
    const validateTabular = assertFunction(stages.validateTabular, 'stages.validateTabular');
    const reconcile = assertFunction(stages.reconcile, 'stages.reconcile');
    const loadChapterGuidelines = assertFunction(
      stages.loadChapterGuidelines,
      'stages.loadChapterGuidelines',
    );
    const loadInstructionalNotes = assertFunction(
      stages.loadInstructionalNotes,
      'stages.loadInstructionalNotes',
    );

    const failures = [];
    const checkAborted = () => {
      if (signal && signal.aborted) {
        const error = new Error('pipeline aborted');
        error.name = 'AbortError';
        throw error;
      }
    };

    // Stage 1: evidence extraction, verbatim-only.
    checkAborted();
    const rawSnippets = await extractEvidence({ note });
    const { accepted: snippets, rejected } = verifyVerbatimSnippets(note, rawSnippets ?? []);
    for (const r of rejected) failures.push({ stage: 'extractEvidence', ...r });
    const boundedSnippets = snippets.slice(0, maxSnippets);
    if (snippets.length > maxSnippets) {
      failures.push({
        stage: 'extractEvidence',
        reason: 'snippet-budget-exceeded',
        dropped: snippets.length - maxSnippets,
      });
    }

    // Stage 2: index navigation, parallel per snippet.
    checkAborted();
    const perSnippet = await mapWithConcurrency(boundedSnippets, maxConcurrency, async (snippet) => {
      const terms = await retrieveTerms({ snippet, topK: topTerms });
      const termList = Array.isArray(terms) ? terms : [];
      const navigation = await navigateIndex({ note, snippet, terms: termList });
      const codes = Array.isArray(navigation?.codes) ? navigation.codes : [];
      return { snippet, term: navigation?.term ?? null, codes };
    });

    const candidateCodes = [];
    const seenCandidates = new Set();
    for (const entry of perSnippet) {
      if (!entry) continue;
      for (const raw of entry.codes) {
        if (!isNonEmptyString(raw)) continue;
        const code = raw.trim().toUpperCase();
        if (seenCandidates.has(code)) continue;
        seenCandidates.add(code);
        candidateCodes.push(code);
      }
    }
    const boundedCandidates = candidateCodes.slice(0, maxCandidates);
    if (candidateCodes.length > maxCandidates) {
      failures.push({
        stage: 'navigateIndex',
        reason: 'candidate-budget-exceeded',
        dropped: candidateCodes.length - maxCandidates,
      });
    }

    // Stage 3: tabular validation, parallel per ICD chapter.
    checkAborted();
    const chapterGroups = groupByChapter(boundedCandidates);
    const chapterResults = await mapWithConcurrency(chapterGroups, maxConcurrency, async (group) => {
      const guidelines = await loadChapterGuidelines({ chapter: group.chapter });
      const tentative = await validateTabular({
        note,
        chapter: group.chapter,
        guidelines: typeof guidelines === 'string' ? guidelines : '',
        candidateCodes: group.codes,
      });
      return Array.isArray(tentative) ? tentative : [];
    });
    const tentativeCodes = mergeParallelResults(chapterResults);

    // Stage 4: reconciliation, single merged call.
    checkAborted();
    const instructionalNotes = await loadInstructionalNotes({ codes: tentativeCodes });
    const reconciled = await reconcile({
      note,
      instructionalNotes: typeof instructionalNotes === 'string' ? instructionalNotes : '',
      tentativeCodes,
    });
    const finalCodes = orderFinalCodes(Array.isArray(reconciled) ? reconciled : [], tentativeCodes);

    return {
      snippets: boundedSnippets,
      perSnippet,
      candidateCodes: boundedCandidates,
      chapterGroups,
      tentativeCodes,
      finalCodes,
      failures,
    };
  }

  return { run, maxConcurrency, topTerms, maxSnippets, maxCandidates };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const runner = createPipelineRunner(config);
  const state = {
    lastRunId: null,
    lastStage: 'idle',
    lastFinalCount: 0,
    lastFailureCount: 0,
  };

  const service = {
    name: `${PREFIX}Orchestrator`,
    config: {
      maxConcurrency: runner.maxConcurrency,
      topTerms: runner.topTerms,
      maxSnippets: runner.maxSnippets,
      maxCandidates: runner.maxCandidates,
    },
    async run(input) {
      const runId = randomUUID();
      state.lastRunId = runId;
      state.lastStage = 'running';
      try {
        const result = await runner.run(input);
        state.lastStage = 'completed';
        state.lastFinalCount = result.finalCodes.length;
        state.lastFailureCount = result.failures.length;
        return { runId, ...result };
      } catch (error) {
        state.lastStage = 'failed';
        state.lastFailureCount += 1;
        throw error;
      }
    },
    status() {
      return { ...state };
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Orchestrator`, service);
  }

  if (ctx.systemPrompt) {
    const statusText = () => {
      const s = service.status();
      return [
        'CLH pipeline orchestrator status:',
        `- stage: ${s.lastStage}`,
        `- maxConcurrency: ${runner.maxConcurrency}`,
        `- topTerms: ${runner.topTerms}`,
        `- lastFinalCodeCount: ${s.lastFinalCount}`,
        `- lastFailureCount: ${s.lastFailureCount}`,
      ].join('\n');
    };
    // Runtime context is visible to direct assembly probes, while the system
    // section keeps the same live status in the real model request even when
    // the host suppresses optional runtime-context snapshots.
    if (typeof ctx.systemPrompt.section === 'function') {
      ctx.systemPrompt.section({
        name: `${PREFIX}StatusSection`,
        order: 20000,
        text: statusText,
      });
    }
    if (typeof ctx.systemPrompt.context === 'function') {
      ctx.systemPrompt.context({
        name: `${PREFIX}Status`,
        order: 900,
        text: statusText,
      });
    }
  }

  return service;
}
