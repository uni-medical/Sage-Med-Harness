// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'confagents-orchestrator';
export const inject = ['agents', 'tools'];

const SERVICE_KEY = 'confagentsOrchestrator';
const TOOL_NAME = 'confagents_orchestrate';
const TRACE_PREFIX = 'confagents-orchestrator';

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number, got ${String(v)}`);
  }
}

function assertProbabilityMap(probs, label) {
  if (!probs || typeof probs !== 'object' || Array.isArray(probs)) {
    throw new TypeError(`${label} must be a plain object mapping option -> probability`);
  }
  const keys = Object.keys(probs);
  if (keys.length === 0) {
    throw new RangeError(`${label} must contain at least one option`);
  }
  let sum = 0;
  for (const k of keys) {
    const p = probs[k];
    assertFiniteNumber(p, `${label}.${k}`);
    if (p < 0 || p > 1) {
      throw new RangeError(`${label}.${k} must be within [0,1], got ${p}`);
    }
    sum += p;
  }
  if (Math.abs(sum - 1) > 1e-6) {
    throw new RangeError(`${label} probabilities must sum to 1 (got ${sum})`);
  }
  return keys;
}

/**
 * Split conformal threshold with finite-sample correction.
 * tau = Quantile(S_cal, ceil((n+1)(1-alpha)) / n)
 * Returns the empirical quantile value (higher = more inclusive).
 */
export function conformalThreshold(scores, alpha) {
  if (!Array.isArray(scores) || scores.length === 0) {
    throw new RangeError('scores must be a non-empty array');
  }
  assertFiniteNumber(alpha, 'alpha');
  if (!(alpha > 0 && alpha < 1)) {
    throw new RangeError(`alpha must be in (0,1), got ${alpha}`);
  }
  for (const s of scores) {
    assertFiniteNumber(s, 'score');
  }
  const n = scores.length;
  const sorted = [...scores].sort((a, b) => a - b);
  const rank = Math.ceil((n + 1) * (1 - alpha));
  if (rank > n) {
    // Not enough calibration points for the requested coverage; use max score.
    return sorted[n - 1];
  }
  const idx = Math.max(0, rank - 1);
  return sorted[idx];
}

/**
 * Build the conformal prediction set for a probability map.
 * Non-conformity score g(x,y) = 1 - p(y|x).
 */
export function predictionSet(probs, tau) {
  const keys = assertProbabilityMap(probs, 'probs');
  assertFiniteNumber(tau, 'tau');
  const set = [];
  for (const k of keys) {
    const score = 1 - probs[k];
    if (score <= tau + 1e-12) {
      set.push(k);
    }
  }
  // Guarantee at least the argmax is present (numerical safety).
  if (set.length === 0) {
    let best = keys[0];
    for (const k of keys) {
      if (probs[k] > probs[best]) best = k;
    }
    set.push(best);
  }
  return set;
}

export function argmaxOption(probs) {
  // Argmax only needs comparable option scores; normalization is enforced by
  // predictionSet/triage, so a partial score map with a declared tie is valid.
  if (!probs || typeof probs !== 'object' || Array.isArray(probs)) {
    throw new TypeError('probs must be a plain object mapping option -> probability');
  }
  const keys = Object.keys(probs);
  if (keys.length === 0) {
    throw new RangeError('probs must contain at least one option');
  }
  for (const k of keys) {
    assertFiniteNumber(probs[k], `probs.${k}`);
    if (probs[k] < 0 || probs[k] > 1) {
      throw new RangeError(`probs.${k} must be within [0,1], got ${probs[k]}`);
    }
  }
  let best = keys[0];
  for (const k of keys) {
    if (probs[k] > probs[best]) best = k;
  }
  return best;
}

/**
 * Triage decision: fast path vs escalate.
 */
export function triage({ probs, calibrationScores, alpha }) {
  const initialAnswer = argmaxOption(probs);
  const tau = conformalThreshold(calibrationScores, alpha);
  const set = predictionSet(probs, tau);
  const escalate = set.length > 1;
  return {
    initialAnswer,
    tau,
    predictionSet: set,
    escalate,
    decision: escalate ? 'escalate' : 'fast-path',
  };
}

/**
 * Dynamic agent selection: map prediction-set options to domains.
 * domainOf may be a function or a plain object map. Falls back to one agent per option.
 */
export function selectAgents(predictionSet, domainOf) {
  if (!Array.isArray(predictionSet) || predictionSet.length === 0) {
    throw new RangeError('predictionSet must be a non-empty array');
  }
  const domains = [];
  const seen = new Set();
  for (const opt of predictionSet) {
    let d;
    if (typeof domainOf === 'function') {
      d = domainOf(opt);
    } else if (domainOf && typeof domainOf === 'object') {
      d = domainOf[opt];
    }
    if (typeof d !== 'string' || d.length === 0) {
      d = `option:${opt}`;
    }
    if (!seen.has(d)) {
      seen.add(d);
      domains.push(d);
    }
  }
  return domains.map((domain, i) => ({
    id: `assist-${i + 1}`,
    domain,
    hypothesis: predictionSet.find((opt) => {
      const mapped = typeof domainOf === 'function' ? domainOf(opt) : domainOf && domainOf[opt];
      return (mapped || `option:${opt}`) === domain;
    }),
  }));
}

/**
 * Bounded iterative loop driver. Pure: caller supplies step function.
 * step(iterationState) -> { subQuestions, retrieved, judgment, candidates }
 * Stops when candidates.length === 1 (unambiguous) or maxIterations reached.
 */
export async function runIterativeLoop({ agent, maxIterations, step, onIteration }) {
  if (!agent || typeof agent !== 'object') {
    throw new TypeError('agent must be an object');
  }
  if (!Number.isInteger(maxIterations) || maxIterations < 1) {
    throw new RangeError(`maxIterations must be a positive integer, got ${maxIterations}`);
  }
  if (typeof step !== 'function') {
    throw new TypeError('step must be a function');
  }
  const iterations = [];
  let stopReason = 'max-iterations';
  let lastJudgment = null;
  for (let i = 1; i <= maxIterations; i += 1) {
    const out = await step({ agent, iteration: i, previous: lastJudgment });
    if (!out || typeof out !== 'object') {
      throw new TypeError('step must return an object');
    }
    const candidates = Array.isArray(out.candidates) ? out.candidates : [];
    const record = {
      iteration: i,
      subQuestions: Array.isArray(out.subQuestions) ? out.subQuestions : [],
      retrieved: Array.isArray(out.retrieved) ? out.retrieved : [],
      judgment: out.judgment ?? null,
      candidates,
    };
    iterations.push(record);
    if (typeof onIteration === 'function') {
      onIteration(record);
    }
    lastJudgment = out.judgment ?? null;
    if (candidates.length === 1) {
      stopReason = 'unambiguous';
      break;
    }
    if (candidates.length === 0) {
      stopReason = 'no-progress';
      break;
    }
  }
  return { iterations, stopReason, finalJudgment: lastJudgment };
}

/**
 * Evidence-weighted synthesis (not simple majority vote).
 * Each report: { domain, answer, confidence (0..1), evidenceStrength (0..1) }
 * Score per option = sum over reports of weight * (answer===option ? 1 : 0)
 * weight = confidence * evidenceStrength
 */
export function synthesize({ initialAnswer, reports, options }) {
  if (!Array.isArray(options) || options.length === 0) {
    throw new RangeError('options must be a non-empty array');
  }
  if (!Array.isArray(reports)) {
    throw new TypeError('reports must be an array');
  }
  const scores = Object.fromEntries(options.map((o) => [o, 0]));
  const support = Object.fromEntries(options.map((o) => [o, []]));
  for (const r of reports) {
    if (!r || typeof r !== 'object') continue;
    const ans = r.answer;
    if (!(ans in scores)) continue;
    const conf = typeof r.confidence === 'number' && Number.isFinite(r.confidence) ? Math.min(1, Math.max(0, r.confidence)) : 0.5;
    const ev = typeof r.evidenceStrength === 'number' && Number.isFinite(r.evidenceStrength) ? Math.min(1, Math.max(0, r.evidenceStrength)) : 0.5;
    const w = conf * ev;
    scores[ans] += w;
    support[ans].push({ domain: r.domain ?? null, weight: w });
  }
  // Tie-break: prefer initial answer, then lexicographic.
  let best = options[0];
  for (const o of options) {
    if (scores[o] > scores[best] + 1e-12) {
      best = o;
    } else if (Math.abs(scores[o] - scores[best]) <= 1e-12) {
      if (o === initialAnswer && best !== initialAnswer) {
        best = o;
      } else if (best !== initialAnswer && o < best) {
        best = o;
      }
    }
  }
  return { finalAnswer: best, scores, support };
}

/**
 * Full orchestration plan (pure, no model calls).
 * Caller supplies mainAgentProbs, calibrationScores, alpha, options, domainOf.
 */
export function planOrchestration({ probs, calibrationScores, alpha, options, domainOf }) {
  const tri = triage({ probs, calibrationScores, alpha });
  if (!tri.escalate) {
    return {
      ...tri,
      agents: [],
      plan: 'fast-path',
    };
  }
  const agents = selectAgents(tri.predictionSet, domainOf);
  return {
    ...tri,
    agents,
    plan: 'collaborate',
  };
}

/* ------------------------------------------------------------------ */
/* DSH integration: model-visible tool driving real child agents       */
/* ------------------------------------------------------------------ */

function textOfContent(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function textOfMessage(message) {
  return message && typeof message === 'object' ? textOfContent(message.content) : '';
}

function parseJsonObject(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  const candidates = [text.trim()];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // Try the next representation.
    }
  }
  return null;
}

function makeUserMessage(text) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'user' }),
  });
}

function buildAssistPrompt({ question, options, predictionSet, agent, iteration, previous }) {
  const lines = [
    `You are the ${agent.domain} specialist AssistAgent in a ConfAgents consultation.`,
    `Domain: ${agent.domain}`,
    `Hypothesis option: ${agent.hypothesis}`,
    `Original question: ${question}`,
    `Candidate options: ${JSON.stringify(options)}`,
    `Conformal prediction set: ${JSON.stringify(predictionSet)}`,
    `Iteration: ${iteration}`,
    `Previous judgment: ${previous === null ? 'none' : JSON.stringify(previous)}`,
    'Analyze the question from your assigned domain, decompose it into critical sub-questions,',
    'review the available evidence, and state your judgment.',
    'Reply with a single JSON object and no prose outside it:',
    '{"answer":"<one option>","confidence":<0..1>,"evidenceStrength":<0..1>,',
    '"candidates":["<plausible option>",...],"subQuestions":["..."],"retrieved":["..."]}',
    'Set candidates to the options your evidence still considers plausible. A single candidate',
    'means your judgment is unambiguous.',
  ];
  return lines.join('\n');
}

function normalizeReport(parsed, agent, predictionSet, options) {
  const answer = typeof parsed.answer === 'string' ? parsed.answer : null;
  const candidatesRaw = Array.isArray(parsed.candidates) ? parsed.candidates : null;
  let candidates;
  if (candidatesRaw !== null) {
    candidates = [...new Set(candidatesRaw.filter((c) => typeof c === 'string' && options.includes(c)))];
  } else {
    candidates = answer !== null && options.includes(answer) ? [answer] : [...predictionSet];
  }
  return {
    domain: agent.domain,
    answer,
    confidence: parsed.confidence,
    evidenceStrength: parsed.evidenceStrength,
    candidates,
    subQuestions: Array.isArray(parsed.subQuestions) ? parsed.subQuestions : [],
    retrieved: Array.isArray(parsed.retrieved) ? parsed.retrieved : [],
  };
}

function childAgentOptions(parent, signal) {
  const current = typeof parent?.model?.current === 'function' ? parent.model.current() : undefined;
  const live = parent?.options ?? {};
  const agentOptions = {};
  if (typeof current?.provider === 'string') agentOptions.provider = current.provider;
  else if (typeof live.provider === 'string') agentOptions.provider = live.provider;
  if (typeof current?.model === 'string') agentOptions.model = current.model;
  else if (typeof live.model === 'string') agentOptions.model = live.model;
  if (typeof current?.reasoningEffort === 'string') agentOptions.reasoningEffort = current.reasoningEffort;
  else if (typeof live.reasoningEffort === 'string') agentOptions.reasoningEffort = live.reasoningEffort;
  if (Number.isInteger(live.maxTokens) && live.maxTokens > 0) agentOptions.maxTokens = live.maxTokens;
  return { agentOptions, signal };
}

async function driveAssistAgent(ctx, exec, { agent, question, options, predictionSet, maxIterations, trace, sessionId }) {
  const parent = exec.agent;
  const parentHeader = parent?.session?.header ?? {};
  const cwd = typeof parentHeader.cwd === 'string' && parentHeader.cwd.length > 0 ? parentHeader.cwd : process.cwd();
  const depth = Number.isInteger(parentHeader.delegationDepth) ? parentHeader.delegationDepth : 0;
  const childSessionId = `${TRACE_PREFIX}-${agent.id}-${randomUUID()}`;
  const { agentOptions, signal } = childAgentOptions(parent, exec.signal);
  const handle = await ctx.agents.create({
    sessionId: childSessionId,
    meta: {
      cwd,
      origin: 'subagent',
      delegationDepth: depth + 1,
      ...(typeof parentHeader.id === 'string' ? { parentSession: parentHeader.id } : {}),
    },
    agentOptions,
    ...(signal === undefined ? {} : { signal }),
  });

  const assistantTexts = [];
  const off = handle.agent.ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'assistant/message') return;
    const data = event.data;
    const text = textOfMessage(data && data.message);
    if (text.length > 0) assistantTexts.push(text);
  });

  const rounds = [];
  const stopReasons = [];
  let previous = null;
  try {
    for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
      const before = assistantTexts.length;
      const prompt = buildAssistPrompt({ question, options, predictionSet, agent, iteration, previous });
      handle.agent.followup(makeUserMessage(prompt));
      await handle.agent.whenIdle();

      const produced = assistantTexts.slice(before);
      const parsed = parseJsonObject(produced[produced.length - 1] ?? '');
      const report = normalizeReport(parsed ?? {}, agent, predictionSet, options);
      const record = {
        iteration,
        domain: agent.domain,
        hypothesis: agent.hypothesis,
        report,
        candidates: report.candidates,
        subQuestions: report.subQuestions,
        retrieved: report.retrieved,
        judgment: report.answer,
      };
      rounds.push(record);
      trace.push({
        id: randomUUID(),
        sessionId,
        type: `${TRACE_PREFIX}/iteration`,
        at: new Date().toISOString(),
        payload: {
          domain: agent.domain,
          iteration,
          candidates: report.candidates,
          answer: report.answer,
        },
      });

      previous = {
        answer: report.answer,
        confidence: report.confidence,
        evidenceStrength: report.evidenceStrength,
        candidates: report.candidates,
      };
      if (report.candidates.length === 1) {
        stopReasons.push('unambiguous');
        break;
      }
      if (report.candidates.length === 0) {
        stopReasons.push('no-progress');
        break;
      }
      if (iteration === maxIterations) stopReasons.push('max-iterations');
    }
  } finally {
    if (typeof off === 'function') off();
    await handle.dispose();
  }

  const last = rounds[rounds.length - 1]?.report ?? {
    domain: agent.domain,
    answer: null,
    confidence: 0.5,
    evidenceStrength: 0.5,
  };
  return {
    domain: agent.domain,
    hypothesis: agent.hypothesis,
    report: last,
    rounds,
    stopReason: stopReasons[stopReasons.length - 1] ?? 'max-iterations',
  };
}

function normalizeToolInput(args, config) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new TypeError('arguments must be an object');
  }
  const { question, options, probs, calibrationScores } = args;
  if (typeof question !== 'string' || question.trim().length === 0) {
    throw new TypeError('question must be a non-empty string');
  }
  if (!Array.isArray(options) || options.length === 0 || options.some((o) => typeof o !== 'string')) {
    throw new TypeError('options must be a non-empty array of strings');
  }
  assertProbabilityMap(probs, 'probs');
  if (!Array.isArray(calibrationScores) || calibrationScores.length === 0) {
    throw new RangeError('calibrationScores must be a non-empty array');
  }
  const alpha = args.alpha ?? config.alpha;
  assertFiniteNumber(alpha, 'alpha');
  if (!(alpha > 0 && alpha < 1)) {
    throw new RangeError(`alpha must be in (0,1), got ${alpha}`);
  }
  const maxIterations = args.maxIterations ?? config.maxIterations;
  if (!Number.isInteger(maxIterations) || maxIterations < 1) {
    throw new RangeError(`maxIterations must be a positive integer, got ${maxIterations}`);
  }
  return {
    question: question.trim(),
    options,
    probs,
    calibrationScores,
    alpha,
    maxIterations,
    domainOf: args.domainOf ?? null,
  };
}

function createOrchestrateTool(ctx, config) {
  return {
    name: TOOL_NAME,
    description:
      'ConfAgents triage-gated orchestration. Computes a split-conformal prediction set from the ' +
      'main agent probabilities and calibration scores. A singleton set returns the fast-path answer ' +
      'without model calls; a larger set dynamically creates one real DSH AssistAgent per mapped ' +
      'domain, drives bounded evidence rounds, and synthesizes a weighted final answer.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The medical question or clinical scenario to analyze.' },
        options: { type: 'array', items: { type: 'string' }, description: 'Candidate answer options.' },
        probs: {
          type: 'object',
          additionalProperties: { type: 'number' },
          description: 'Main-agent probability for each option; values must sum to 1.',
        },
        calibrationScores: {
          type: 'array',
          items: { type: 'number' },
          description: 'Held-out split-conformal non-conformity scores (1 - p(true option)).',
        },
        alpha: { type: 'number', description: 'Miscoverage rate in (0,1); defaults to plugin config.' },
        domainOf: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Optional option -> specialist domain map used for dynamic agent selection.',
        },
        maxIterations: { type: 'integer', description: 'Per-agent bounded deliberation rounds.' },
      },
      required: ['question', 'options', 'probs', 'calibrationScores'],
      additionalProperties: false,
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const input = normalizeToolInput(args, config);
      const tri = triage(input);
      const sessionId = exec?.agent?.id ?? exec?.agent?.session?.id ?? null;
      const traceEntry = (type, payload) => ({
        id: randomUUID(),
        sessionId,
        type: `${TRACE_PREFIX}/${type}`,
        at: new Date().toISOString(),
        payload,
      });

      config.trace.push(traceEntry('triage', {
        decision: tri.decision,
        tau: tri.tau,
        predictionSet: tri.predictionSet,
        initialAnswer: tri.initialAnswer,
        alpha: input.alpha,
      }));

      if (!tri.escalate) {
        const result = {
          decision: tri.decision,
          escalated: false,
          tau: tri.tau,
          predictionSet: tri.predictionSet,
          initialAnswer: tri.initialAnswer,
          agents: [],
          iterations: 0,
          modelCalls: 0,
          stopReasons: [],
          scores: Object.fromEntries(input.options.map((o) => [o, o === tri.initialAnswer ? 1 : 0])),
          finalAnswer: tri.initialAnswer,
        };
        config.trace.push(traceEntry('synthesis', { finalAnswer: result.finalAnswer, scores: result.scores }));
        return result;
      }

      if (!exec || !exec.agent) {
        throw new Error('confagents_orchestrate requires a calling agent to create AssistAgents');
      }
      const planned = selectAgents(tri.predictionSet, input.domainOf);
      config.trace.push(traceEntry('selection', {
        predictionSet: tri.predictionSet,
        agents: planned.map((a) => ({ id: a.id, domain: a.domain, hypothesis: a.hypothesis })),
      }));

      const assists = [];
      let modelCalls = 0;
      for (const plannedAgent of planned) {
        const out = await driveAssistAgent(ctx, exec, {
          agent: plannedAgent,
          question: input.question,
          options: input.options,
          predictionSet: tri.predictionSet,
          maxIterations: input.maxIterations,
          trace: config.trace,
          sessionId,
        });
        modelCalls += out.rounds.length;
        assists.push(out);
      }

      const reports = assists.map((a) => a.report);
      const synthesis = synthesize({
        initialAnswer: tri.initialAnswer,
        reports,
        options: input.options,
      });
      config.trace.push(traceEntry('synthesis', {
        reports: reports.map((r) => ({
          domain: r.domain,
          answer: r.answer,
          confidence: r.confidence,
          evidenceStrength: r.evidenceStrength,
        })),
        finalAnswer: synthesis.finalAnswer,
        scores: synthesis.scores,
      }));

      return {
        decision: tri.decision,
        escalated: true,
        tau: tri.tau,
        predictionSet: tri.predictionSet,
        initialAnswer: tri.initialAnswer,
        agents: assists.map((a) => a.domain),
        iterations: assists.reduce((sum, a) => sum + a.rounds.length, 0),
        modelCalls,
        stopReasons: assists.map((a) => a.stopReason),
        reports: assists.map((a) => ({
          domain: a.domain,
          hypothesis: a.hypothesis,
          answer: a.report.answer,
          confidence: a.report.confidence,
          evidenceStrength: a.report.evidenceStrength,
          stopReason: a.stopReason,
          rounds: a.rounds.length,
        })),
        scores: synthesis.scores,
        support: synthesis.support,
        finalAnswer: synthesis.finalAnswer,
      };
    },
  };
}

export function apply(ctx, config = {}) {
  const maxIterations = Number.isInteger(config.maxIterations) && config.maxIterations > 0 ? config.maxIterations : 3;
  const alpha = typeof config.alpha === 'number' && config.alpha > 0 && config.alpha < 1 ? config.alpha : 0.05;
  const domainOf = config.domainOf ?? null;
  const trace = [];

  const runtimeConfig = { maxIterations, alpha, trace };

  const service = {
    name: SERVICE_KEY,
    config: { maxIterations, alpha },
    conformalThreshold,
    predictionSet,
    argmaxOption,
    triage,
    selectAgents,
    runIterativeLoop,
    synthesize,
    planOrchestration: (input) => planOrchestration({ ...input, alpha: input.alpha ?? alpha, domainOf: input.domainOf ?? domainOf }),
    getTrace: () => trace.slice(),
    clearTrace: () => { trace.length = 0; },
  };

  ctx.provide(SERVICE_KEY, service);
  ctx.tools.register(createOrchestrateTool(ctx, runtimeConfig));
  return service;
}