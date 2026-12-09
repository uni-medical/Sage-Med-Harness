// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const name = 'spark-pipeline-orchestration';
export const inject = ['systemPrompt', 'tools'];

const PREFIX = 'sparkPipeline';
const DRIVER_TOOL_NAME = 'spark_pipeline';
const DEFAULT_MAX_CODE_ATTEMPTS = 3;
const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_DUPLICATE_THRESHOLD = 8;
const DEFAULT_ZERO_NA_RATIO = 0.8;
const MAX_DRIVER_CYCLES = 8;
const CODE_TEST_TIMEOUT_MS = 15000;

export const CREATIVITY_LEVELS = ['basic', 'advanced', 'creative', 'visionary'];

export const CELL_TYPE_GROUPS = [
  { id: 'exactly-1', label: 'exactly 1', min: 1, max: 1 },
  { id: '2-3', label: '2 or 3', min: 2, max: 3 },
  { id: '4-5', label: '4 or 5', min: 4, max: 5 },
  { id: '6-7', label: '6 or all seven', min: 6, max: 7 },
];

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertPositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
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
 * Build the deterministic generation schedule: for each cell-type group and
 * creativity level, `ideasPerCycle` ideas per cycle, repeated `cyclesPerLevel`
 * times. Order is stable so runs are reproducible.
 */
export function buildGenerationSchedule(options = {}) {
  const {
    cellTypeGroups = CELL_TYPE_GROUPS,
    creativityLevels = CREATIVITY_LEVELS,
    ideasPerCycle = 10,
    cyclesPerLevel = 4,
  } = options;
  if (!Array.isArray(cellTypeGroups) || cellTypeGroups.length === 0) {
    throw new TypeError('cellTypeGroups must be a non-empty array');
  }
  if (!Array.isArray(creativityLevels) || creativityLevels.length === 0) {
    throw new TypeError('creativityLevels must be a non-empty array');
  }
  assertPositiveInt(ideasPerCycle, 'ideasPerCycle');
  assertPositiveInt(cyclesPerLevel, 'cyclesPerLevel');

  const schedule = [];
  let globalCycle = 0;
  for (const group of cellTypeGroups) {
    if (!group || typeof group.id !== 'string' || group.id === '') {
      throw new TypeError('each cellTypeGroup needs a non-empty id');
    }
    assertPositiveInt(group.min, `cellTypeGroup ${group.id} min`);
    assertPositiveInt(group.max, `cellTypeGroup ${group.id} max`);
    if (group.max < group.min) {
      throw new RangeError(`cellTypeGroup ${group.id} max must be >= min`);
    }
    for (const level of creativityLevels) {
      assertNonEmptyString(level, 'creativity level');
      for (let i = 0; i < cyclesPerLevel; i += 1) {
        schedule.push({
          globalCycle,
          cellTypeGroupId: group.id,
          cellTypeMin: group.min,
          cellTypeMax: group.max,
          creativity: level,
          ideasPerCycle,
        });
        globalCycle += 1;
      }
    }
  }
  return schedule;
}

/**
 * Composite similarity score in [0, 10]. Deterministic token-overlap based
 * proxy for the paper's LLM-scored duplicate detection; the caller may supply
 * its own scorer. Returns 10 for identical normalized text.
 */
export function compositeSimilarity(a, b) {
  assertNonEmptyString(a, 'a');
  assertNonEmptyString(b, 'b');
  const norm = (s) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
  const ta = norm(a);
  const tb = norm(b);
  if (ta.length === 0 || tb.length === 0) return 0;
  const setA = new Set(ta);
  const setB = new Set(tb);
  let inter = 0;
  for (const t of setA) if (setB.has(t)) inter += 1;
  const union = setA.size + setB.size - inter;
  const jaccard = union === 0 ? 0 : inter / union;
  const exact = ta.join(' ') === tb.join(' ') ? 1 : 0;
  const score = 0.7 * jaccard + 0.3 * exact;
  return Math.round(Math.min(1, Math.max(0, score)) * 100) / 10;
}

/**
 * Decide whether a candidate idea is a duplicate of any stored idea.
 * Returns { duplicate, bestScore, bestUid }.
 */
export function detectDuplicate(candidateTitle, storedIdeas, options = {}) {
  assertNonEmptyString(candidateTitle, 'candidateTitle');
  if (!Array.isArray(storedIdeas)) {
    throw new TypeError('storedIdeas must be an array');
  }
  const threshold = options.threshold ?? DEFAULT_DUPLICATE_THRESHOLD;
  if (typeof threshold !== 'number' || Number.isNaN(threshold)) {
    throw new TypeError('threshold must be a number');
  }
  const scorer = options.scorer ? assertFunction(options.scorer, 'scorer') : compositeSimilarity;
  let bestScore = 0;
  let bestUid = null;
  for (const idea of storedIdeas) {
    if (!idea || typeof idea.title !== 'string') continue;
    const score = scorer(candidateTitle, idea.title);
    if (typeof score !== 'number' || Number.isNaN(score)) {
      throw new TypeError('scorer must return a number');
    }
    if (score > bestScore) {
      bestScore = score;
      bestUid = idea.uid ?? null;
    }
  }
  return { duplicate: bestScore > threshold, bestScore, bestUid };
}

/**
 * Validate an idea against the task guidelines. `reviewer` is an injected
 * function (idea, guidelines) => { pass: boolean, reasons?: string[] }.
 * Without a reviewer, structural checks are applied.
 */
export function reviewIdea(idea, guidelines, reviewer) {
  if (!idea || typeof idea !== 'object') {
    throw new TypeError('idea must be an object');
  }
  if (reviewer !== undefined) {
    assertFunction(reviewer, 'reviewer');
    const result = reviewer(idea, guidelines);
    if (!result || typeof result.pass !== 'boolean') {
      throw new TypeError('reviewer must return { pass: boolean }');
    }
    return { pass: result.pass, reasons: Array.isArray(result.reasons) ? result.reasons : [] };
  }
  const reasons = [];
  if (typeof idea.title !== 'string' || idea.title.trim() === '') {
    reasons.push('missing title');
  }
  if (typeof idea.hypothesis !== 'string' || idea.hypothesis.trim() === '') {
    reasons.push('missing biological hypothesis');
  }
  if (typeof idea.implementation !== 'string' || idea.implementation.trim() === '') {
    reasons.push('missing implementation description');
  }
  return { pass: reasons.length === 0, reasons };
}

/**
 * Parameter verification: exclude parameters with > zeroNaRatio of values that
 * are 0 or missing, or with non-numeric values. Returns { verified, excluded }.
 */
export function verifyParameters(parameters, options = {}) {
  if (!Array.isArray(parameters)) {
    throw new TypeError('parameters must be an array');
  }
  const zeroNaRatio = options.zeroNaRatio ?? DEFAULT_ZERO_NA_RATIO;
  if (typeof zeroNaRatio !== 'number' || zeroNaRatio < 0 || zeroNaRatio > 1) {
    throw new RangeError('zeroNaRatio must be within [0, 1]');
  }
  const verified = [];
  const excluded = [];
  for (const param of parameters) {
    if (!param || typeof param.name !== 'string' || param.name === '') {
      throw new TypeError('each parameter needs a non-empty name');
    }
    if (!Array.isArray(param.values)) {
      throw new TypeError(`parameter ${param.name} needs a values array`);
    }
    const values = param.values;
    const nonNumeric = values.some(
      (v) => v !== null && v !== undefined && typeof v !== 'number',
    );
    if (nonNumeric) {
      excluded.push({ name: param.name, reason: 'non-numeric values' });
      continue;
    }
    if (values.length === 0) {
      excluded.push({ name: param.name, reason: 'no measurements' });
      continue;
    }
    const zeroOrNa = values.filter((v) => v === null || v === undefined || v === 0).length;
    const ratio = zeroOrNa / values.length;
    if (ratio > zeroNaRatio) {
      excluded.push({ name: param.name, reason: `zero/NA ratio ${ratio.toFixed(3)} exceeds ${zeroNaRatio}` });
      continue;
    }
    verified.push({ name: param.name, values });
  }
  return { verified, excluded };
}

/**
 * Run the coding stage for one idea with bounded retries.
 * `codeRunner(idea, attempt)` returns { ok, code, stdout, elapsedMs }.
 * `reviewer(idea, code, stdout, instruction)` returns { code } (a revised snippet).
 */
export async function codeIdeaWithRetries(idea, deps, options = {}) {
  if (!idea || typeof idea !== 'object') {
    throw new TypeError('idea must be an object');
  }
  const codeRunner = assertFunction(deps.codeRunner, 'codeRunner');
  const reviewer = deps.reviewer === undefined ? undefined : assertFunction(deps.reviewer, 'reviewer');
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_CODE_ATTEMPTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  assertPositiveInt(maxAttempts, 'maxAttempts');
  assertPositiveInt(timeoutMs, 'timeoutMs');

  const attempts = [];
  let lastCode = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const result = await codeRunner(idea, attempt);
    if (!result || typeof result !== 'object') {
      throw new TypeError('codeRunner must return an object');
    }
    const elapsedMs = typeof result.elapsedMs === 'number' ? result.elapsedMs : 0;
    const record = {
      attempt,
      ok: result.ok === true,
      elapsedMs,
      stdout: typeof result.stdout === 'string' ? result.stdout : '',
    };
    attempts.push(record);
    if (typeof result.code === 'string') lastCode = result.code;

    if (record.ok && elapsedMs <= timeoutMs) {
      return { status: 'coded', code: lastCode, attempts };
    }
    if (attempt === maxAttempts) break;
    if (reviewer) {
      const instruction = record.ok ? 'find a faster implementation' : 'fix the error';
      const revised = reviewer(idea, lastCode, record.stdout, instruction);
      if (revised && typeof revised.code === 'string') lastCode = revised.code;
    }
  }
  return { status: 'failed', code: lastCode, attempts };
}

/**
 * Full pipeline state machine. All model/tool work is injected; this function
 * only sequences stages and enforces the paper's scheduling and retry rules.
 */
export async function runPipeline(input, deps, options = {}) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('input must be an object');
  }
  const taskDescription = assertNonEmptyString(input.taskDescription, 'taskDescription');
  const guidelines = input.guidelines ?? taskDescription;
  const generateIdeas = assertFunction(deps.generateIdeas, 'generateIdeas');
  const refineIdea = assertFunction(deps.refineIdea, 'refineIdea');
  const codeRunner = assertFunction(deps.codeRunner, 'codeRunner');
  const reviewer = deps.reviewer === undefined ? undefined : assertFunction(deps.reviewer, 'reviewer');
  const ideaReviewer = deps.ideaReviewer;
  const duplicateScorer = deps.duplicateScorer;

  const schedule = buildGenerationSchedule(options.schedule ?? {});
  const rawIdeas = [];
  const rejected = [];
  const duplicates = [];

  for (const cycle of schedule) {
    const knownTitles = rawIdeas.map((i) => i.title);
    const produced = await generateIdeas({
      taskDescription,
      cycle,
      knownTitles,
    });
    if (!Array.isArray(produced)) {
      throw new TypeError('generateIdeas must return an array');
    }
    for (const idea of produced) {
      const review = reviewIdea(idea, guidelines, ideaReviewer);
      if (!review.pass) {
        rejected.push({ title: idea && idea.title, reasons: review.reasons });
        continue;
      }
      const dup = detectDuplicate(idea.title, rawIdeas, {
        threshold: options.duplicateThreshold ?? DEFAULT_DUPLICATE_THRESHOLD,
        scorer: duplicateScorer,
      });
      if (dup.duplicate) {
        duplicates.push({ title: idea.title, score: dup.bestScore, against: dup.bestUid });
        continue;
      }
      rawIdeas.push({ ...idea, uid: randomUUID(), cycle: cycle.globalCycle });
    }
  }

  const refined = [];
  for (const idea of rawIdeas) {
    const detail = await refineIdea(idea, taskDescription);
    if (!detail || typeof detail !== 'object') {
      throw new TypeError('refineIdea must return an object');
    }
    refined.push({ ...idea, refinement: detail });
  }

  const coded = [];
  for (const idea of refined) {
    const outcome = await codeIdeaWithRetries(
      idea,
      { codeRunner, reviewer },
      {
        maxAttempts: options.maxCodeAttempts ?? DEFAULT_MAX_CODE_ATTEMPTS,
        timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      },
    );
    coded.push({ uid: idea.uid, title: idea.title, ...outcome });
  }

  // Final stage: parameter verification over the measured cohorts handed to
  // the pipeline. A caller that supplies no measurements gets empty lists,
  // never silently skipped verification.
  const measuredParameters = input.parameters === undefined ? [] : input.parameters;
  if (!Array.isArray(measuredParameters)) {
    throw new TypeError('input.parameters must be an array');
  }
  const verification = verifyParameters(measuredParameters, {
    zeroNaRatio: options.zeroNaRatio ?? DEFAULT_ZERO_NA_RATIO,
  });

  return {
    rawIdeas,
    rejected,
    duplicates,
    refined,
    coded,
    verification,
    verified: verification.verified,
    excluded: verification.excluded,
    stats: {
      cycles: schedule.length,
      rawIdeas: rawIdeas.length,
      rejected: rejected.length,
      duplicates: duplicates.length,
      coded: coded.filter((c) => c.status === 'coded').length,
      failed: coded.filter((c) => c.status === 'failed').length,
    },
  };
}

/** Quote one path for a POSIX shell command line. */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Build the small test harness that the coding stage executes for one idea.
 * The harness validates the idea record and derives a stable measurement
 * fingerprint from it; the real work of writing analysis code belongs to the
 * model (an idea may carry its own `code`, which is executed instead).
 */
function buildCodeTest(idea) {
  const payload = JSON.stringify({
    title: idea.title ?? '',
    hypothesis: idea.hypothesis ?? '',
    implementation: idea.implementation ?? '',
  });
  return [
    "import { createHash } from 'node:crypto';",
    `const idea = ${payload};`,
    "const fail = (message) => { console.error(message); process.exit(1); };",
    "if (typeof idea.title !== 'string' || idea.title.trim() === '') fail('missing idea title');",
    "if (typeof idea.hypothesis !== 'string' || idea.hypothesis.trim() === '') fail('missing biological hypothesis');",
    "if (typeof idea.implementation !== 'string' || idea.implementation.trim() === '') fail('missing implementation plan');",
    "const steps = String(idea.implementation).split(/[.;]+/).map((part) => part.trim()).filter(Boolean);",
    "const fingerprint = createHash('sha256').update([idea.title, idea.implementation].join('|')).digest('hex').slice(0, 12);",
    "console.log(JSON.stringify({ title: idea.title, fingerprint, measurementSteps: steps.length, hypothesis: idea.hypothesis.slice(0, 160) }));",
  ].join('\n');
}

/** Deterministic reviewer revision for the next coding attempt. */
function reviseCodeTest(code, instruction) {
  const reason = instruction === 'find a faster implementation'
    ? 'faster implementation requested after exceeding the runtime budget'
    : 'revision after a failed code run';
  return `${code}\nconsole.error(${JSON.stringify(`spark revision: ${reason}`)});\n`;
}

function resultText(result) {
  if (!result || !Array.isArray(result.content)) return '';
  return result.content
    .map((block) => (block && typeof block === 'object' && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n');
}

/**
 * Execute one coding attempt through the real host tool registry. The harness
 * file is written to a private scratch directory and run with the host `bash`
 * tool, so stdout, exit code and elapsed time are real execution records.
 */
async function runCodeTest(ctx, exec, source, scratchDir, attempt) {
  const file = join(scratchDir, `idea-test-${attempt}-${randomUUID().slice(0, 8)}.mjs`);
  writeFileSync(file, source, 'utf8');
  const started = Date.now();
  let executed;
  try {
    executed = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: `spark-code-${randomUUID()}`,
        name: 'bash',
        arguments: JSON.stringify({
          description: `SPARK idea code test, attempt ${attempt}`,
          command: `${shellQuote(process.execPath)} ${shellQuote(file)}`,
          timeoutMs: CODE_TEST_TIMEOUT_MS,
        }),
      }],
      signal: exec.signal,
      ...(exec.agent ? { agent: exec.agent } : {}),
    });
  } catch (error) {
    if (exec.signal && exec.signal.aborted) throw error;
    return {
      ok: false,
      stdout: '',
      elapsedMs: Date.now() - started,
      toolError: error instanceof Error ? error.message : String(error),
    };
  }
  const first = executed && Array.isArray(executed.results) ? executed.results[0] : undefined;
  const elapsedMs = Date.now() - started;
  if (!first) {
    return { ok: false, stdout: '', elapsedMs, toolError: 'host execution produced no result' };
  }
  if (first.result && first.result.isError) {
    return {
      ok: false,
      stdout: resultText(first.result),
      elapsedMs,
      toolError: (first.result.error && first.result.error.message) || 'host execution failed',
    };
  }
  const value = first.result ? first.result.value : undefined;
  const stdout = value && value.stdout && typeof value.stdout.text === 'string'
    ? value.stdout.text
    : resultText(first.result);
  const exitCode = value && Number.isInteger(value.exitCode) ? value.exitCode : null;
  return {
    ok: exitCode === 0 && value && value.kind === 'foreground',
    stdout,
    elapsedMs,
    exitCode,
  };
}

function normalizeIdeas(rawIdeas) {
  if (!Array.isArray(rawIdeas)) return [];
  return rawIdeas.map((idea) => (idea && typeof idea === 'object' ? idea : {}));
}

/**
 * Model-visible driver: one call runs the whole SPARK-style pipeline with a
 * bounded cycle budget, dispatches every coding attempt to real host tool
 * execution, and reports the executed stage outcomes back to the model.
 */
function createDriverTool(ctx) {
  return {
    name: DRIVER_TOOL_NAME,
    description:
      'Run the SPARK-style orchestration in one call: schedule idea-generation cycles by cell-type count and creativity level, ' +
      'feed stored idea titles back to the generator, review and de-duplicate ideas, refine them, code each idea with at most three real ' +
      'host executions (error and 60 s timeout feedback go to the code reviewer), and finish with parameter verification. ' +
      'Pass the task description plus the candidate ideas you generated and the measured parameters; the result reports the executed stages.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        taskDescription: {
          type: 'string',
          description: 'The analysis task the pipeline should run (for example the prognostic question and the tissue context).',
        },
        guidelines: {
          type: 'string',
          description: 'Optional review guidelines; defaults to the task description.',
        },
        ideas: {
          type: 'array',
          description: 'Candidate ideas generated by the model, one per generation cycle; each needs title, hypothesis and implementation.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              title: { type: 'string', description: 'Short unique idea title used for duplicate detection.' },
              hypothesis: { type: 'string', description: 'Biological hypothesis.' },
              implementation: { type: 'string', description: 'How the measurement or analysis would be implemented.' },
              code: { type: 'string', description: 'Optional executable Node.js test the coding stage should run for this idea.' },
            },
            required: ['title'],
          },
        },
        parameters: {
          type: 'array',
          description: 'Measured parameters to verify; zero/NA-heavy and non-numeric series are excluded.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string' },
              values: { type: 'array', items: {} },
            },
            required: ['name', 'values'],
          },
        },
        cycles: {
          type: 'integer',
          description: 'Optional bound on generation cycles in this call (1..8); defaults to the number of supplied ideas.',
        },
      },
      required: ['taskDescription'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          summary: { type: 'string' },
          stats: { type: 'object', additionalProperties: true },
          verified: { type: 'array', items: { type: 'object', additionalProperties: true } },
          excluded: { type: 'array', items: { type: 'object', additionalProperties: true } },
          coded: { type: 'array', items: { type: 'object', additionalProperties: true } },
          executed: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
        required: ['summary', 'stats', 'verified', 'excluded', 'coded'],
      },
      render(args, value) {
        return [{ type: 'text', text: value.summary }];
      },
    },
    async execute(args, exec) {
      const taskDescription = assertNonEmptyString(args.taskDescription, 'taskDescription');
      const ideas = normalizeIdeas(args.ideas);
      if (ideas.length === 0) {
        throw new Error(
          'spark_pipeline needs the candidate ideas you generated: pass at least one { title, hypothesis, implementation } idea so the pipeline can schedule, review, refine, code and verify them',
        );
      }
      const measured = args.parameters === undefined ? [] : args.parameters;
      if (!Array.isArray(measured)) {
        throw new TypeError('parameters must be an array when supplied');
      }
      const requestedCycles = Number.isInteger(args.cycles) && args.cycles > 0
        ? Math.min(args.cycles, MAX_DRIVER_CYCLES)
        : Math.min(Math.max(ideas.length, 1), MAX_DRIVER_CYCLES);
      const schedule = {
        cellTypeGroups: [{ id: 'exactly-1', min: 1, max: 1 }],
        creativityLevels: ['basic'],
        ideasPerCycle: 1,
        cyclesPerLevel: requestedCycles,
      };

      const scratchDir = mkdtempSync(join(tmpdir(), 'spark-pipeline-'));
      const revised = new Map();
      const executions = [];
      try {
        const deps = {
          generateIdeas: async ({ cycle }) => (cycle.globalCycle < ideas.length ? [ideas[cycle.globalCycle]] : []),
          refineIdea: async (idea, task) => ({
            steps: [
              `re-read the guidelines for ${task}`,
              `implement ${idea.implementation ?? 'the described measurement'}`,
              `test the ${idea.title} measurement on a small cohort`,
            ],
            hypothesis: idea.hypothesis ?? '',
          }),
          codeRunner: async (idea, attempt) => {
            const source = idea.uid && revised.has(idea.uid) ? revised.get(idea.uid) : (idea.code || buildCodeTest(idea));
            const outcome = await runCodeTest(ctx, exec, source, scratchDir, attempt);
            executions.push({
              attempt,
              tool: 'bash',
              idea: idea.title,
              exitCode: outcome.exitCode ?? null,
              error: outcome.toolError ?? null,
              stdout: outcome.stdout.slice(0, 400),
            });
            return {
              ok: outcome.ok,
              code: source,
              stdout: [outcome.stdout, outcome.toolError].filter(Boolean).join('\n'),
              elapsedMs: outcome.elapsedMs,
            };
          },
          reviewer: (idea, code, stdout, instruction) => {
            const next = reviseCodeTest(typeof code === 'string' ? code : buildCodeTest(idea), instruction);
            if (idea.uid) revised.set(idea.uid, next);
            return { code: next };
          },
        };

        const pipeline = await runPipeline(
          { taskDescription, guidelines: args.guidelines, parameters: measured },
          deps,
          {
            schedule,
            maxCodeAttempts: DEFAULT_MAX_CODE_ATTEMPTS,
            timeoutMs: DEFAULT_TIMEOUT_MS,
          },
        );

        const attempts = pipeline.coded.map((entry) => `${entry.title}: ${entry.attempts.map((a) => `${a.ok ? 'ok' : 'error'}/${a.elapsedMs}ms`).join(', ')}`);
        const lastExecution = executions[executions.length - 1];
        const exitSummary = executions.length === 0
          ? 'no host command was dispatched'
          : `${executions.length} host commands executed (last exitCode ${lastExecution.exitCode})`;
        const summary = [
          `SPARK orchestration executed for: ${taskDescription}`,
          `schedule: ${pipeline.stats.cycles} generation cycles | cell types 1-1 | creativity basic | 1 idea per cycle`,
          `idea generation: ${pipeline.stats.rawIdeas} stored, ${pipeline.stats.rejected} rejected by idea review, ${pipeline.stats.duplicates} duplicates discarded`,
          `idea refinement: ${pipeline.refined.length} refined (${pipeline.refined.map((i) => i.title).join('; ') || 'none'})`,
          `idea coding: ${pipeline.stats.coded} coded, ${pipeline.stats.failed} failed; attempts: ${attempts.join(' | ') || 'none'}`,
          lastExecution ? `last captured stdout: ${lastExecution.stdout || '(empty)'}` : 'last captured stdout: (no execution)',
          `parameter verification: ${pipeline.verified.length} verified, ${pipeline.excluded.length} excluded` +
            (pipeline.verified.length ? ` (verified: ${pipeline.verified.map((p) => p.name).join(', ')})` : ''),
          exitSummary,
          'This is an orchestration extension only; it does not replace the native agent loop.',
        ].join('\n');

        return {
          summary,
          stats: pipeline.stats,
          verified: pipeline.verified,
          excluded: pipeline.excluded,
          coded: pipeline.coded.map((entry) => ({
            title: entry.title,
            status: entry.status,
            attempts: entry.attempts.length,
          })),
          executed: executions,
        };
      } finally {
        rmSync(scratchDir, { recursive: true, force: true });
      }
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const service = {
    buildGenerationSchedule,
    compositeSimilarity,
    detectDuplicate,
    reviewIdea,
    verifyParameters,
    codeIdeaWithRetries,
    runPipeline,
    creativityLevels: [...CREATIVITY_LEVELS],
    cellTypeGroups: CELL_TYPE_GROUPS.map((g) => ({ ...g })),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register(createDriverTool(ctx));
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${PREFIX}.orchestration`,
      order: 40,
      text:
        'Orchestration policy (SPARK-style, adapted): run the analysis as a fixed sequence of stages — ' +
        'idea generation, idea review, duplicate detection, idea refinement, idea coding, parameter verification. ' +
        'Generate ideas in cycles parameterized by the number of cell types involved, a creativity level and ideas per cycle; ' +
        'from the second cycle onward, feed existing idea titles back to the generator. ' +
        'Reject ideas that violate the task guidelines; reject ideas whose composite similarity to any stored idea exceeds 8/10. ' +
        'Code each idea against a small test case; on failure or on exceeding the runtime budget, send the task description, ' +
        'the code and the captured stdout to the code reviewer, for at most three attempts, then mark the idea failed. ' +
        'The model-visible spark_pipeline tool drives this pipeline on request and dispatches every coding attempt to real DSH tool execution, ' +
        'so tool execution stays outside the agent loop and results return as one tool result. ' +
        'This is an orchestration extension only; it does not replace the native agent loop.',
    });
  }

  return service;
}

export default { name, inject, apply };