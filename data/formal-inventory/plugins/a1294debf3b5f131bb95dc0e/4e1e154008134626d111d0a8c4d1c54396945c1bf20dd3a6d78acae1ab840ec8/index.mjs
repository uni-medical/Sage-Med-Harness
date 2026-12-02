// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'medagents-orchestrator';
export const inject = ['agents', 'tools'];

export const TOOL = 'medagents_consultation';

const DEFAULTS = Object.freeze({
  questionExperts: 5,
  optionExperts: 2,
  maxAttempts: 5,
  maxDomains: 8,
  maxDomainLength: 80,
});

const STAGES = Object.freeze([
  'expert-gathering',
  'analysis-proposition',
  'report-summarization',
  'collaborative-consultation',
  'decision-making',
]);

const GENERIC_DOMAIN = /^(domain|domains|field|fields|specialty|specialties|speciality|specialities|subfield|subfields|question|questions|option|options|medical|also|and|the|of)$/i;
const GENERIC_DOMAIN_PHRASE = /^(?:(?:medical|clinical)\s+)?(?:domain|field|specialty|speciality|subfield|question|option)s?$/i;
const LEADING_MARKER = /^(?:also|and|the|of|domain|field|specialty|speciality|subfield)$/i;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function assertPositiveInt(value, label, { min = 1, max = 64 } = {}) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${label} must be an integer in [${min}, ${max}], got ${String(value)}`);
  }
  return value;
}

function normalizeConfig(config) {
  const raw = isPlainObject(config) ? config : {};
  const merged = { ...DEFAULTS, ...raw };
  return Object.freeze({
    questionExperts: assertPositiveInt(merged.questionExperts, 'questionExperts', { min: 1, max: 16 }),
    optionExperts: assertPositiveInt(merged.optionExperts, 'optionExperts', { min: 1, max: 16 }),
    maxAttempts: assertPositiveInt(merged.maxAttempts, 'maxAttempts', { min: 1, max: 32 }),
    maxDomains: assertPositiveInt(merged.maxDomains, 'maxDomains', { min: 1, max: 32 }),
    maxDomainLength: assertPositiveInt(merged.maxDomainLength, 'maxDomainLength', { min: 8, max: 512 }),
  });
}

function normalizeDomainLabel(label, maxLength) {
  const cleaned = String(label)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0) return null;
  return cleaned.slice(0, maxLength);
}

/**
 * Remove leading discourse/marker words so that "Also Neurology" becomes
 * "Neurology" rather than a single noise label.
 */
function stripLeadingMarkers(label) {
  const words = label.split(/\s+/).filter(Boolean);
  while (words.length > 0 && LEADING_MARKER.test(words[0])) words.shift();
  return words.join(' ');
}

/**
 * Deterministically derive candidate domain labels from free text.
 * This is a lexical heuristic (explicit "Domain:" markers plus capitalised
 * medical terms), NOT a model call and NOT a claim of the paper's LLM-based
 * expert gathering.
 */
export function extractDomainCandidates(text, { maxDomains = 8, maxDomainLength = 80 } = {}) {
  assertNonEmptyString(text, 'text');
  const limit = assertPositiveInt(maxDomains, 'maxDomains', { min: 1, max: 32 });
  const len = assertPositiveInt(maxDomainLength, 'maxDomainLength', { min: 8, max: 512 });

  const found = [];
  const seen = new Set();
  const push = (label) => {
    const normalized = normalizeDomainLabel(label, len);
    if (!normalized) return;
    const value = stripLeadingMarkers(normalized);
    if (!value) return;
    if (GENERIC_DOMAIN.test(value) || GENERIC_DOMAIN_PHRASE.test(value)) return;
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push(value);
  };

  // Explicit markers are the strongest signal. Only the value after the colon
  // is a domain; the marker word itself must never become a role domain.
  const explicit = /(?:domain|field|specialty|speciality|subfield)\s*[:\-]\s*([A-Za-z][A-Za-z /&-]{1,60})/gi;
  let match;
  while ((match = explicit.exec(text)) !== null) {
    push(match[1]);
    if (found.length >= limit) return found;
  }

  // Fall back to capitalised medical terms; drop leading "Also"/"And"/marker
  // tokens and deduplicate case-insensitively.
  const capitalised = /\b([A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})?)\b/g;
  while ((match = capitalised.exec(text)) !== null) {
    push(match[1]);
    if (found.length >= limit) return found;
  }

  return found;
}

/**
 * Build the ordered stage plan for a MedAgents-style consultation.
 * Pure function: same input -> same plan (apart from the generated planId).
 */
export function buildConsultationPlan(input, config = {}) {
  if (!isPlainObject(input)) {
    throw new TypeError('input must be an object with question and options');
  }
  const cfg = normalizeConfig(config);
  const question = assertNonEmptyString(input.question, 'input.question');

  const rawOptions = input.options;
  if (!Array.isArray(rawOptions) || rawOptions.length === 0) {
    throw new TypeError('input.options must be a non-empty array');
  }
  const options = rawOptions.map((opt, index) => {
    if (isPlainObject(opt)) {
      const text = assertNonEmptyString(opt.text, `input.options[${index}].text`);
      const letter = opt.letter === undefined
        ? String.fromCharCode(65 + index)
        : assertNonEmptyString(opt.letter, `input.options[${index}].letter`);
      return Object.freeze({ letter, text });
    }
    const text = assertNonEmptyString(opt, `input.options[${index}]`);
    return Object.freeze({ letter: String.fromCharCode(65 + index), text });
  });

  const optionText = options.map((o) => `${o.letter}. ${o.text}`).join(' ');

  const questionDomains = extractDomainCandidates(question, {
    maxDomains: cfg.maxDomains,
    maxDomainLength: cfg.maxDomainLength,
  });
  const optionDomains = extractDomainCandidates(optionText, {
    maxDomains: cfg.maxDomains,
    maxDomainLength: cfg.maxDomainLength,
  });

  const questionRoles = [];
  for (let i = 0; i < cfg.questionExperts; i += 1) {
    const domain = questionDomains[i % Math.max(questionDomains.length, 1)] ?? 'General Internal Medicine';
    questionRoles.push(Object.freeze({ id: `q${i + 1}`, kind: 'question', domain }));
  }
  const optionRoles = [];
  for (let i = 0; i < cfg.optionExperts; i += 1) {
    const domain = optionDomains[i % Math.max(optionDomains.length, 1)] ?? 'Clinical Decision Making';
    optionRoles.push(Object.freeze({ id: `o${i + 1}`, kind: 'option', domain }));
  }

  const stages = [];
  stages.push(Object.freeze({
    stage: 'expert-gathering',
    order: 1,
    roles: Object.freeze([...questionRoles, ...optionRoles]),
    parallel: true,
  }));
  stages.push(Object.freeze({
    stage: 'analysis-proposition',
    order: 2,
    questionAnalyses: Object.freeze(questionRoles.map((r) => Object.freeze({ roleId: r.id, domain: r.domain }))),
    optionAnalyses: Object.freeze(optionRoles.map((r) => Object.freeze({ roleId: r.id, domain: r.domain, dependsOn: 'question-analyses' }))),
    parallel: true,
  }));
  stages.push(Object.freeze({
    stage: 'report-summarization',
    order: 3,
    role: 'report-assistant',
    inputs: Object.freeze(['question-analyses', 'option-analyses']),
    parallel: false,
  }));
  stages.push(Object.freeze({
    stage: 'collaborative-consultation',
    order: 4,
    voters: Object.freeze([...questionRoles, ...optionRoles].map((r) => r.id)),
    maxAttempts: cfg.maxAttempts,
    stopWhen: 'all-voters-yes-or-max-attempts',
    parallel: false,
  }));
  stages.push(Object.freeze({
    stage: 'decision-making',
    order: 5,
    role: 'decision-maker',
    inputs: Object.freeze(['final-report', 'question', 'options']),
    outputFormat: 'option-letter',
    parallel: false,
  }));

  return Object.freeze({
    planId: randomUUID(),
    stages: Object.freeze(stages),
    stageNames: STAGES,
    config: cfg,
    question,
    options: Object.freeze(options),
  });
}

/**
 * Evaluate one consultation round deterministically.
 * votes: array of { roleId, vote: 'YES'|'NO', modification?: string }
 */
export function evaluateConsultationRound(votes, { attempt = 1, maxAttempts = 5 } = {}) {
  if (!Array.isArray(votes) || votes.length === 0) {
    throw new TypeError('votes must be a non-empty array');
  }
  const attemptNo = assertPositiveInt(attempt, 'attempt', { min: 1, max: 1024 });
  const maxAtt = assertPositiveInt(maxAttempts, 'maxAttempts', { min: 1, max: 1024 });

  const seen = new Set();
  const dissenters = [];
  const modifications = [];
  for (let i = 0; i < votes.length; i += 1) {
    const entry = votes[i];
    if (!isPlainObject(entry)) {
      throw new TypeError(`votes[${i}] must be an object`);
    }
    const roleId = assertNonEmptyString(entry.roleId, `votes[${i}].roleId`);
    if (seen.has(roleId)) {
      throw new Error(`duplicate vote for role ${roleId}`);
    }
    seen.add(roleId);
    const vote = String(entry.vote ?? '').trim().toUpperCase();
    if (vote !== 'YES' && vote !== 'NO') {
      throw new TypeError(`votes[${i}].vote must be YES or NO, got ${String(entry.vote)}`);
    }
    if (vote === 'NO') {
      dissenters.push(roleId);
      const mod = typeof entry.modification === 'string' ? entry.modification.trim() : '';
      if (mod.length > 0) {
        modifications.push(Object.freeze({ roleId, modification: mod }));
      }
    }
  }

  const unanimous = dissenters.length === 0;
  const exhausted = !unanimous && attemptNo >= maxAtt;
  return Object.freeze({
    attempt: attemptNo,
    unanimous,
    exhausted,
    shouldRevise: !unanimous && !exhausted,
    dissenters: Object.freeze(dissenters),
    modifications: Object.freeze(modifications),
  });
}

/**
 * Validate a decision-maker output against the available option letters.
 */
export function parseDecision(output, options) {
  assertNonEmptyString(output, 'output');
  if (!Array.isArray(options) || options.length === 0) {
    throw new TypeError('options must be a non-empty array');
  }
  const letters = options.map((opt, index) => {
    if (isPlainObject(opt)) return assertNonEmptyString(opt.letter, `options[${index}].letter`).toUpperCase();
    return String.fromCharCode(65 + index);
  });
  const match = /\b([A-Z])\b/.exec(String(output).toUpperCase());
  if (!match) {
    throw new Error('decision output does not contain an option letter');
  }
  const letter = match[1];
  if (!letters.includes(letter)) {
    throw new Error(`decision letter ${letter} is not among available options ${letters.join(',')}`);
  }
  return Object.freeze({ letter, index: letters.indexOf(letter) });
}

/**
 * The model-visible driving entry for the orchestration stage. Planning and
 * round evaluation are the same pure decisions exposed on the service, so a
 * DSH turn can actually invoke the MedAgents loop instead of only loading an
 * uncalled service.
 */
export function createConsultationTool(defaultConfig) {
  const cfg = normalizeConfig(defaultConfig);

  return {
    name: TOOL,
    description:
      'MedAgents five-stage consultation planner. Builds the expert-gathering, ' +
      'analysis-proposition, report-summarization, collaborative-consultation and ' +
      'decision-making plan; when votes are supplied, returns the deterministic ' +
      'revision/termination decision and refuses calls beyond maxAttempts.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        question: {
          type: 'string',
          description: 'The clinical question to consult on.',
        },
        options: {
          type: 'array',
          description: 'Candidate answer options, as strings or {letter,text} objects.',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  letter: { type: 'string' },
                  text: { type: 'string' },
                },
                required: ['text'],
              },
            ],
          },
        },
        config: {
          type: 'object',
          additionalProperties: false,
          description: 'Per-task thresholds; omitted values fall back to the service defaults.',
          properties: {
            questionExperts: { type: 'integer', minimum: 1, maximum: 16 },
            optionExperts: { type: 'integer', minimum: 1, maximum: 16 },
            maxAttempts: { type: 'integer', minimum: 1, maximum: 32 },
          },
        },
        votes: {
          type: 'array',
          description: 'One vote per expert for the current consultation round.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              roleId: { type: 'string' },
              vote: { type: 'string', enum: ['YES', 'NO'] },
              modification: { type: 'string' },
            },
            required: ['roleId', 'vote'],
          },
        },
        attempt: {
          type: 'integer',
          minimum: 1,
          maximum: 1024,
          description: 'Current round number; defaults to 1 when votes are supplied.',
        },
      },
      required: ['question', 'options'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      if (!isPlainObject(args)) {
        throw new TypeError('arguments must be an object');
      }
      const question = assertNonEmptyString(args.question, 'question');
      if (args.config !== undefined && !isPlainObject(args.config)) {
        throw new TypeError('config must be an object when supplied');
      }
      const plan = buildConsultationPlan(
        { question, options: args.options },
        { ...cfg, ...(args.config ?? {}) },
      );

      const result = { tool: TOOL, plan };
      if (args.votes !== undefined) {
        if (!Array.isArray(args.votes)) {
          throw new TypeError('votes must be an array when supplied');
        }
        const attempt = args.attempt === undefined
          ? 1
          : assertPositiveInt(args.attempt, 'attempt', { min: 1, max: 1024 });
        const maxAttempts = plan.config.maxAttempts;
        if (attempt > maxAttempts) {
          throw new RangeError(
            `attempt ${attempt} exceeds maxAttempts ${maxAttempts}: consultation exhausted; ` +
              'terminate the loop and stop revising',
          );
        }
        result.decision = evaluateConsultationRound(args.votes, { attempt, maxAttempts });
      } else if (args.attempt !== undefined) {
        assertPositiveInt(args.attempt, 'attempt', { min: 1, max: 1024 });
      }

      return result;
    },
  };
}

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const cfg = normalizeConfig(config);

  const service = Object.freeze({
    name,
    config: cfg,
    stages: STAGES,
    plan: (input, override) => buildConsultationPlan(input, { ...cfg, ...(isPlainObject(override) ? override : {}) }),
    evaluateRound: (votes, opts = {}) => evaluateConsultationRound(votes, { maxAttempts: cfg.maxAttempts, ...opts }),
    parseDecision,
    extractDomainCandidates: (text) => extractDomainCandidates(text, cfg),
  });

  if (typeof ctx.provide === 'function') {
    ctx.provide('medagentsOrchestrator', service);
  }
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register(createConsultationTool(cfg));
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {});
  }
  return service;
}