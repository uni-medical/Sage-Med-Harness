// LOCKED: false
// LOCKED: false
/**
 * ACP (Agentic Cognitive Profiling) orchestration extension for DSH.
 *
 * This Plugin implements a deterministic, reusable ACP-style skeleton:
 *   route -> specialised examiner -> verification loop -> aggregation
 *
 * Every examiner prompt is built from the same immutable four-part template
 * (taskIntroduction, guidelines, outputFormat, examples). Examiners may only
 * quantify through registered deterministic tools, so the orchestration stays
 * reproducible and free of model, network, or file access.
 *
 * The Plugin is a pure extension: it never replaces the native Agent loop and
 * never installs an AgentFactory. It exposes one model-visible tool
 * (`acp_orchestrate`) plus an `acpOrchestrationService` for hosts.
 */

export const name = 'acp-orchestration';

/** Services this Plugin needs from the host context. */
export const inject = ['tools'];

/** Verification retries after the first generation: 3 retries => 4 generations. */
export const MAX_VERIFY_ITERATIONS = 3;

export const SERVICE_NAME = 'acpOrchestrationService';

export const ORCHESTRATION_TOOL_NAME = 'acp_orchestrate';

export const ORCHESTRATION_TOOL_DESCRIPTION =
  'ACP orchestration: route each tagged task to its registered specialised examiner, ' +
  'run the ACP verification loop (regenerate on verifier feedback, up to 3 retries, then ' +
  'accept without verification) and return the structured aggregate report. Deterministic; ' +
  'quantification happens only through registered deterministic tools, with no model, ' +
  'network, or file access.';

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertFunction(value, label) {
  if (typeof value !== 'function') throw new TypeError(`${label} must be a function`);
}

/**
 * Build one immutable examiner prompt template out of its four mandatory parts.
 */
export function buildExaminerTemplate(parts) {
  if (!isPlainObject(parts)) throw new TypeError('examiner template must be an object');
  const { taskIntroduction, guidelines, outputFormat, examples } = parts;
  assertNonEmptyString(taskIntroduction, 'taskIntroduction');
  assertNonEmptyString(guidelines, 'guidelines');
  assertNonEmptyString(outputFormat, 'outputFormat');
  if (!Array.isArray(examples) || examples.length === 0) {
    throw new TypeError('examples must be a non-empty array');
  }
  const frozenExamples = examples.map((example, index) => {
    assertNonEmptyString(example, `examples[${index}]`);
    return example;
  });
  return Object.freeze({
    taskIntroduction,
    guidelines,
    outputFormat,
    examples: Object.freeze(frozenExamples),
  });
}

/**
 * Render a template deterministically into the examiner prompt.
 */
export function renderTemplate(template) {
  if (!isPlainObject(template)) throw new TypeError('template must be an object');
  assertNonEmptyString(template.taskIntroduction, 'taskIntroduction');
  assertNonEmptyString(template.guidelines, 'guidelines');
  assertNonEmptyString(template.outputFormat, 'outputFormat');
  if (!Array.isArray(template.examples)) throw new TypeError('examples must be an array');
  const lines = [
    '## Task Introduction',
    template.taskIntroduction,
    '',
    '## Guidelines',
    template.guidelines,
    '',
    '## Output Format',
    template.outputFormat,
    '',
    '## Examples',
  ];
  template.examples.forEach((example, index) => {
    lines.push(`Example ${index + 1}: ${example}`);
  });
  return lines.join('\n');
}

/**
 * Deterministic tool registry. Examiners may only quantify through this
 * registry, which keeps every ACP primitive reproducible.
 */
export function createToolRegistry() {
  const tools = new Map();
  return {
    register(toolName, fn) {
      assertNonEmptyString(toolName, 'tool name');
      assertFunction(fn, 'tool implementation');
      if (tools.has(toolName)) throw new Error(`tool already registered: ${toolName}`);
      tools.set(toolName, fn);
      return this;
    },
    has(toolName) {
      return tools.has(toolName);
    },
    list() {
      return [...tools.keys()].sort();
    },
    call(toolName, args) {
      const fn = tools.get(toolName);
      if (!fn) throw new Error(`unknown tool: ${toolName}`);
      return fn(args);
    },
  };
}

/**
 * Register the standard deterministic quantification tools.
 */
export function registerDefaultTools(registry) {
  if (!registry || typeof registry.register !== 'function') {
    throw new TypeError('registry must be a tool registry');
  }
  registry.register('listLength', (args) => {
    if (!isPlainObject(args) || !Array.isArray(args.list)) {
      throw new TypeError('listLength requires { list: array }');
    }
    return args.list.length;
  });
  registry.register('keywordCheck', (args) => {
    if (!isPlainObject(args)) throw new TypeError('keywordCheck requires an object');
    const { transcript, keywords } = args;
    if (typeof transcript !== 'string') throw new TypeError('transcript must be a string');
    if (!Array.isArray(keywords)) throw new TypeError('keywords must be an array');
    const hits = keywords.filter((k) => typeof k === 'string' && k.length > 0 && transcript.includes(k));
    return { hits, count: hits.length };
  });
  registry.register('dedupeList', (args) => {
    if (!isPlainObject(args) || !Array.isArray(args.list)) {
      throw new TypeError('dedupeList requires { list: array }');
    }
    const seen = new Set();
    const out = [];
    for (const item of args.list) {
      if (typeof item !== 'string') throw new TypeError('list items must be strings');
      const key = item.trim();
      if (key === '' || seen.has(key)) continue;
      seen.add(key);
      out.push(key);
    }
    return out;
  });
  registry.register('countMatches', (args) => {
    if (!isPlainObject(args)) throw new TypeError('countMatches requires an object');
    const { observed, expected } = args;
    if (!Array.isArray(observed) || !Array.isArray(expected)) {
      throw new TypeError('observed and expected must be arrays');
    }
    const exp = new Set(expected.map((x) => String(x)));
    let matched = 0;
    for (const o of observed) if (exp.has(String(o))) matched += 1;
    return { matched, total: expected.length };
  });
  return registry;
}

/**
 * Create an orchestrator instance.
 * examiners: Map<taskType, { template, handler }>
 *   handler(input, tools) -> { primitives, evidence }
 * verifier: (input, examinerOutput) -> { ok: boolean, feedback?: string }
 * summarizer: (verifiedResults) -> report object
 */
export function createOrchestrator(options) {
  if (!isPlainObject(options)) throw new TypeError('options must be an object');
  const { examiners, verifier, summarizer, tools, maxIterations } = options;
  if (!(examiners instanceof Map) || examiners.size === 0) {
    throw new TypeError('examiners must be a non-empty Map');
  }
  assertFunction(verifier, 'verifier');
  assertFunction(summarizer, 'summarizer');
  if (!tools || typeof tools.call !== 'function') {
    throw new TypeError('tools must be a tool registry');
  }
  const limit = maxIterations === undefined ? MAX_VERIFY_ITERATIONS : maxIterations;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new TypeError('maxIterations must be a non-negative integer');
  }

  function route(taskType) {
    assertNonEmptyString(taskType, 'taskType');
    const examiner = examiners.get(taskType);
    if (!examiner) throw new Error(`no examiner registered for task type: ${taskType}`);
    return examiner;
  }

  function runExaminer(taskType, input) {
    const examiner = route(taskType);
    const prompt = renderTemplate(examiner.template);
    const output = examiner.handler(input, tools);
    if (!isPlainObject(output) || !('primitives' in output)) {
      throw new TypeError(`examiner for ${taskType} must return { primitives, evidence }`);
    }
    return { prompt, output };
  }

  function runWithVerification(taskType, input) {
    let attempt = 0;
    let last = null;
    let lastFeedback = null;
    while (attempt <= limit) {
      const { prompt, output } = runExaminer(taskType, input);
      const verdict = verifier(input, output);
      if (!isPlainObject(verdict) || typeof verdict.ok !== 'boolean') {
        throw new TypeError('verifier must return { ok: boolean, feedback?: string }');
      }
      last = { taskType, prompt, output, verdict, attempts: attempt + 1 };
      if (verdict.ok) return last;
      lastFeedback = verdict.feedback ?? null;
      attempt += 1;
    }
    return { ...last, acceptedWithoutVerification: true, lastFeedback };
  }

  function run(items) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new TypeError('items must be a non-empty array');
    }
    const results = items.map((item) => {
      if (!isPlainObject(item)) throw new TypeError('each item must be an object');
      assertNonEmptyString(item.taskType, 'item.taskType');
      return runWithVerification(item.taskType, item);
    });
    const report = summarizer(results);
    return { results, report };
  }

  return { route, runExaminer, runWithVerification, run };
}

/**
 * Default verifier: checks that every primitive value is a finite number or
 * a non-empty string, and that evidence references appear in the input text.
 */
export function defaultVerifier(input, examinerOutput) {
  if (!isPlainObject(examinerOutput) || !isPlainObject(examinerOutput.primitives)) {
    return { ok: false, feedback: 'examiner output missing primitives object' };
  }
  const transcript = typeof input.transcript === 'string' ? input.transcript : '';
  const problems = [];
  for (const [key, value] of Object.entries(examinerOutput.primitives)) {
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) problems.push(`primitive ${key} is not finite`);
    } else if (typeof value === 'string') {
      if (value.trim() === '') problems.push(`primitive ${key} is empty`);
    } else if (Array.isArray(value)) {
      for (const v of value) {
        if (typeof v !== 'string' || v.trim() === '') {
          problems.push(`primitive ${key} contains invalid entry`);
          break;
        }
      }
    } else {
      problems.push(`primitive ${key} has unsupported type`);
    }
  }
  const evidence = Array.isArray(examinerOutput.evidence) ? examinerOutput.evidence : [];
  for (const ev of evidence) {
    if (typeof ev !== 'string' || ev.trim() === '') {
      problems.push('evidence entry is empty');
      continue;
    }
    if (transcript !== '' && !transcript.includes(ev)) {
      problems.push(`evidence not found in transcript: ${ev}`);
    }
  }
  if (problems.length > 0) {
    return { ok: false, feedback: problems.join('; ') };
  }
  return { ok: true };
}

/**
 * Default summarizer: aggregates verified primitives into a structured report.
 */
export function defaultSummarizer(results) {
  if (!Array.isArray(results)) throw new TypeError('results must be an array');
  const tasks = results.map((r) => ({
    taskType: r.taskType,
    primitives: r.output.primitives,
    verified: r.verdict.ok === true,
    attempts: r.attempts,
    acceptedWithoutVerification: r.acceptedWithoutVerification === true,
  }));
  const verifiedCount = tasks.filter((t) => t.verified).length;
  return {
    taskCount: tasks.length,
    verifiedCount,
    unverifiedCount: tasks.length - verifiedCount,
    tasks,
  };
}

/**
 * Deterministic examiner for the `listLength` task type. It quantifies only
 * through the registered `listLength` tool and cites every supplied item as
 * evidence, so the verifier can reject fabricated evidence.
 */
export function createListLengthExaminer() {
  return {
    template: buildExaminerTemplate({
      taskIntroduction: 'Count the items supplied with one listLength task.',
      guidelines:
        'Quantify only with the registered listLength deterministic tool. ' +
        'Cite every supplied item as evidence and never invent evidence.',
      outputFormat: 'Return { primitives: { n }, evidence: [every supplied item] }.',
      examples: ['items [alpha, beta] -> listLength([alpha, beta]) = 2, evidence ["alpha", "beta"]'],
    }),
    handler(input, tools) {
      if (!isPlainObject(input)) throw new TypeError('listLength examiner requires an object input');
      const items = input.items === undefined ? [] : input.items;
      if (!Array.isArray(items)) throw new TypeError('listLength examiner items must be an array');
      for (const item of items) assertNonEmptyString(item, 'listLength examiner item');
      const n = tools.call('listLength', { list: items });
      return { primitives: { n }, evidence: [...items] };
    },
  };
}

/** Examiners registered by default, keyed by task type. */
export function createDefaultExaminers() {
  return new Map([['listLength', createListLengthExaminer()]]);
}

/**
 * Build a default orchestrator with the standard tools and verifier.
 */
export function createDefaultOrchestrator(examiners, options = {}) {
  const registry = options.tools ?? registerDefaultTools(createToolRegistry());
  return createOrchestrator({
    examiners: examiners === undefined ? createDefaultExaminers() : examiners,
    verifier: options.verifier ?? defaultVerifier,
    summarizer: options.summarizer ?? defaultSummarizer,
    tools: registry,
    maxIterations: options.maxIterations,
  });
}

/**
 * Normalise one model-supplied task into the orchestrator input shape.
 */
function normalizeTask(task) {
  if (!isPlainObject(task)) throw new TypeError('each task must be an object');
  assertNonEmptyString(task.taskType, 'task.taskType');
  const transcript = task.transcript === undefined ? '' : task.transcript;
  if (typeof transcript !== 'string') throw new TypeError('task.transcript must be a string');
  const items = task.items === undefined ? [] : task.items;
  if (!Array.isArray(items)) throw new TypeError('task.items must be an array');
  for (const item of items) assertNonEmptyString(item, 'task.items entry');
  return { taskType: task.taskType, transcript, items: [...items] };
}

/**
 * The model-visible ACP orchestration tool definition. It is a plain raw JSON
 * Schema definition so it needs no authoring helpers from the host.
 */
export function buildOrchestrationToolDefinition(service) {
  if (!service || typeof service.runTasks !== 'function') {
    throw new TypeError('service must expose runTasks');
  }
  return {
    name: ORCHESTRATION_TOOL_NAME,
    description: ORCHESTRATION_TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tasks: {
          type: 'array',
          description: 'Tagged tasks; each one is routed to its registered examiner by taskType.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              taskType: {
                type: 'string',
                description: 'Registered examiner key, for example "listLength".',
              },
              transcript: {
                type: 'string',
                description: 'Transcript text the verifier checks evidence against.',
              },
              items: {
                type: 'array',
                description: 'Deterministic inputs the examiner may quantify.',
                items: { type: 'string' },
              },
            },
            required: ['taskType'],
          },
        },
      },
      required: ['tasks'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          results: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                taskType: { type: 'string' },
                prompt: { type: 'string' },
                attempts: { type: 'integer' },
                output: { type: 'object' },
                verdict: { type: 'object' },
              },
              required: ['taskType', 'prompt', 'attempts', 'output', 'verdict'],
            },
          },
          report: {
            type: 'object',
            properties: {
              taskCount: { type: 'integer' },
              verifiedCount: { type: 'integer' },
              unverifiedCount: { type: 'integer' },
              tasks: { type: 'array', items: { type: 'object' } },
            },
          },
        },
        required: ['results', 'report'],
      },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value) }];
      },
    },
    async execute(args, exec) {
      if (exec && exec.signal && exec.signal.aborted) {
        throw new Error(`${ORCHESTRATION_TOOL_NAME} was cancelled before execution`);
      }
      if (!isPlainObject(args) || !Array.isArray(args.tasks)) {
        throw new TypeError(`${ORCHESTRATION_TOOL_NAME} requires { tasks: array }`);
      }
      return service.runTasks(args.tasks);
    },
  };
}

/**
 * Build the ACP orchestration service shared by the tool and by hosts that
 * discover it through `acpOrchestrationService`.
 */
export function createService(config = {}) {
  const options = isPlainObject(config) ? config : {};
  const service = {
    name: SERVICE_NAME,
    maxVerifyIterations: MAX_VERIFY_ITERATIONS,
    orchestrationToolName: ORCHESTRATION_TOOL_NAME,
    buildExaminerTemplate,
    renderTemplate,
    createToolRegistry,
    registerDefaultTools,
    createOrchestrator,
    createDefaultOrchestrator,
    createListLengthExaminer,
    createDefaultExaminers,
    defaultVerifier,
    defaultSummarizer,
    runTasks(tasks) {
      if (!Array.isArray(tasks) || tasks.length === 0) {
        throw new TypeError('tasks must be a non-empty array');
      }
      const normalized = tasks.map(normalizeTask);
      return createDefaultOrchestrator(service.createDefaultExaminers(), options).run(normalized);
    },
  };
  return Object.freeze(service);
}

/**
 * DSH plugin apply. Registers the model-visible orchestration tool and an
 * `acpOrchestrationService`. It never replaces the native Agent loop or the
 * native AgentFactory; the orchestrator runs inside a normal Agent turn when
 * the model calls the tool.
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') throw new TypeError('ctx.provide is required');
  if (!ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new TypeError('acp-orchestration requires the tools service');
  }
  const service = createService(config);
  ctx.provide(SERVICE_NAME, service);
  ctx.effect(() => ctx.tools.register(buildOrchestrationToolDefinition(service)));
  return service;
}

export default { name, inject, apply };