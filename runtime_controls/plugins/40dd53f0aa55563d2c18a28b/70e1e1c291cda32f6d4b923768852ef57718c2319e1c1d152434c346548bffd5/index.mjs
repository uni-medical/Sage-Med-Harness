// LOCKED: false
/**
 * healthcare-planner-orchestration — deterministic consultation-planning
 * extension for the DSH Agent orchestration layer.
 *
 * The paper (Healthcare agent, `037_healthcare-agent.pdf`) splits each
 * consultation turn into four stages: decide the task (diagnosis /
 * explanation / recommendation), decide whether more information is needed,
 * drive a bounded multi-round inquiry loop, and render the plan into the
 * model context. This plugin implements exactly that routing layer as a pure,
 * deterministic adapter and exposes it to the host in two ways:
 *
 * - a `healthcarePlanner` service (`plan` / `runLoop` / `render` / `config`),
 *   so an embedding application can drive the planner programmatically;
 * - a `healthcare-planner-plan` prompt section, so the live agent loop sees
 *   the plan for the *current* turn before it proposes an answer.
 *
 * The live plan is computed in the `agent/inbox/claimed` event: the loop
 * claims the pending user message, emits that event, and only afterwards
 * assembles the prompt. Computing the plan there (instead of reading the
 * session log, which has not been appended yet) is what makes the section
 * reflect this turn rather than the previous one. Plans are kept per
 * `Session` in a WeakMap, so concurrent agents never see each other's state
 * and finished sessions are collected with the map entry.
 *
 * Scope and limits: the cue tables are keyword heuristics used for *routing*
 * only. They are not medical knowledge, they do not diagnose, and the plugin
 * never fabricates clinical advice, clinical validation, or a safety review.
 * The inquiry loop is bounded by `maxRounds`; this extension service does not
 * replace the DSH AgentFactory or the agent loop, and it does not perform
 * memory summarisation or report generation.
 */

const PLUGIN_NAME = 'healthcare-planner-orchestration';
const SERVICE_KEY = 'healthcarePlanner';
const SECTION_NAME = 'healthcare-planner-plan';
/** Ordered after the harness persona sections, before tool-specific guidance. */
const SECTION_ORDER = 55;
/** Loop event that carries the claimed user message of the current turn. */
const INBOX_CLAIMED = 'agent/inbox/claimed';
const DEFAULT_MIN_COVERAGE = 2;
const DEFAULT_MAX_ROUNDS = 4;

const TASK_DIAGNOSIS = 'diagnosis';
const TASK_EXPLANATION = 'explanation';
const TASK_RECOMMENDATION = 'recommendation';
const TASKS = [TASK_DIAGNOSIS, TASK_EXPLANATION, TASK_RECOMMENDATION];

// Deterministic keyword tables. These are heuristic routing cues, not medical knowledge.
const DIAGNOSIS_CUES = [
  'symptom', 'symptoms', 'pain', 'ache', 'fever', 'cough', 'nausea', 'dizzy',
  'dizziness', 'rash', 'swelling', 'bleeding', 'fatigue', 'diagnose', 'diagnosis',
  'what is wrong', 'what could be', 'why do i', 'why am i', 'feel sick', 'hurts',
];
const EXPLANATION_CUES = [
  'what does', 'what is', 'explain', 'meaning of', 'mean', 'how does',
  'why does', 'difference between', 'cause of', 'causes of', 'understand',
];
const RECOMMENDATION_CUES = [
  'should i', 'what should', 'recommend', 'advice', 'suggest', 'how can i',
  'how do i', 'what can i do', 'treatment', 'manage', 'relief', 'relieve',
  'diet', 'exercise', 'lifestyle', 'next steps',
];

// Information-coverage probes: each satisfied probe counts as gathered info.
const COVERAGE_PROBES = [
  { id: 'duration', patterns: ['for ', 'since ', 'days', 'weeks', 'months', 'years', 'hour', 'duration', 'how long'] },
  { id: 'severity', patterns: ['mild', 'moderate', 'severe', 'intense', 'sharp', 'dull', 'scale', 'out of 10', 'worse', 'better'] },
  { id: 'location', patterns: ['chest', 'head', 'abdomen', 'stomach', 'back', 'leg', 'arm', 'throat', 'left', 'right', 'side'] },
  { id: 'history', patterns: ['history', 'before', 'previously', 'past', 'chronic', 'diagnosed', 'condition'] },
  { id: 'medication', patterns: ['medication', 'medicine', 'drug', 'pill', 'dose', 'taking', 'prescribed', 'treatment'] },
  { id: 'trigger', patterns: ['trigger', 'when i', 'after ', 'during ', 'worse when', 'started when'] },
];

const EMERGENCY_CUES = [
  'chest pain', 'cannot breathe', 'can not breathe', 'difficulty breathing',
  'unconscious', 'severe bleeding', 'suicidal', 'stroke', 'seizure',
  '180/120', 'anaphylaxis', 'overdose',
];

const NO_PLAN_TEXT = 'Healthcare planner: no plan has been computed for this turn yet; '
  + 'keep gathering information instead of answering from assumption.';

function normalizeText(value) {
  if (typeof value !== 'string') return '';
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

function countCueHits(text, cues) {
  let hits = 0;
  for (const cue of cues) {
    if (text.includes(cue)) hits += 1;
  }
  return hits;
}

function detectEmergency(text) {
  for (const cue of EMERGENCY_CUES) {
    if (text.includes(cue)) return cue;
  }
  return null;
}

function coverageReport(text) {
  const satisfied = [];
  const missing = [];
  for (const probe of COVERAGE_PROBES) {
    const hit = probe.patterns.some((p) => text.includes(p));
    if (hit) satisfied.push(probe.id);
    else missing.push(probe.id);
  }
  return { satisfied, missing };
}

/**
 * Pure planner. Given the latest patient message and the accumulated
 * conversation memory (array of prior message strings), decide the task
 * label and whether more inquiry is required.
 */
export function planConsultation(input, config = {}) {
  if (input === null || typeof input !== 'object') {
    throw new TypeError('planConsultation: input must be an object');
  }
  const { latestMessage, memory = [] } = input;
  if (typeof latestMessage !== 'string' || latestMessage.trim() === '') {
    throw new TypeError('planConsultation: latestMessage must be a non-empty string');
  }
  if (!Array.isArray(memory)) {
    throw new TypeError('planConsultation: memory must be an array');
  }
  for (const m of memory) {
    if (typeof m !== 'string') {
      throw new TypeError('planConsultation: memory entries must be strings');
    }
  }

  const minCoverage = Number.isInteger(config.minCoverage) && config.minCoverage >= 0
    ? config.minCoverage
    : DEFAULT_MIN_COVERAGE;
  const maxRounds = Number.isInteger(config.maxRounds) && config.maxRounds > 0
    ? config.maxRounds
    : DEFAULT_MAX_ROUNDS;
  const round = Number.isInteger(input.round) && input.round >= 0 ? input.round : 0;

  const latest = normalizeText(latestMessage);
  const combined = normalizeText([...memory, latestMessage].join(' \n '));

  const emergency = detectEmergency(combined);

  const diagHits = countCueHits(latest, DIAGNOSIS_CUES);
  const explHits = countCueHits(latest, EXPLANATION_CUES);
  const recHits = countCueHits(latest, RECOMMENDATION_CUES);

  let task;
  if (diagHits === 0 && explHits === 0 && recHits === 0) {
    // No explicit cue: default to diagnosis when symptoms are being described,
    // otherwise recommendation (the safest generic fallback).
    task = coverageReport(combined).satisfied.length > 0 ? TASK_DIAGNOSIS : TASK_RECOMMENDATION;
  } else if (diagHits >= explHits && diagHits >= recHits) {
    task = TASK_DIAGNOSIS;
  } else if (explHits >= recHits) {
    task = TASK_EXPLANATION;
  } else {
    task = TASK_RECOMMENDATION;
  }

  const coverage = coverageReport(combined);
  const coverageCount = coverage.satisfied.length;

  let needsInquiry;
  let stopReason;
  if (emergency) {
    needsInquiry = false;
    stopReason = 'emergency';
  } else if (task !== TASK_DIAGNOSIS) {
    // Explanation and recommendation tasks answer directly per the paper's flow.
    needsInquiry = false;
    stopReason = 'direct-answer';
  } else if (coverageCount >= minCoverage) {
    needsInquiry = false;
    stopReason = 'sufficient-information';
  } else if (round >= maxRounds) {
    needsInquiry = false;
    stopReason = 'round-budget-exhausted';
  } else {
    needsInquiry = true;
    stopReason = 'insufficient-information';
  }

  return {
    task,
    needsInquiry,
    stopReason,
    emergency,
    round,
    coverage: { satisfied: coverage.satisfied, missing: coverage.missing, count: coverageCount },
    scores: { diagnosis: diagHits, explanation: explHits, recommendation: recHits },
  };
}

/**
 * Bounded inquiry loop driver. Repeatedly calls the planner over a growing
 * memory until the planner says stop or the round budget is exhausted.
 * `nextQuestion` is a pure callback that receives the plan and returns the
 * next inquiry question string (or null to stop).
 */
export function runInquiryLoop(initial, nextQuestion, config = {}) {
  if (initial === null || typeof initial !== 'object') {
    throw new TypeError('runInquiryLoop: initial must be an object');
  }
  if (typeof nextQuestion !== 'function') {
    throw new TypeError('runInquiryLoop: nextQuestion must be a function');
  }
  const maxRounds = Number.isInteger(config.maxRounds) && config.maxRounds > 0
    ? config.maxRounds
    : DEFAULT_MAX_ROUNDS;

  const memory = Array.isArray(initial.memory) ? [...initial.memory] : [];
  const transcript = [];
  let latestMessage = initial.latestMessage;
  let round = 0;
  let plan = planConsultation({ latestMessage, memory, round }, config);

  while (plan.needsInquiry && round < maxRounds) {
    const question = nextQuestion(plan);
    if (typeof question !== 'string' || question.trim() === '') {
      transcript.push({ round, plan, question: null, stopped: 'no-question' });
      break;
    }
    transcript.push({ round, plan, question });
    memory.push(latestMessage);
    memory.push(question);
    // Simulated patient reply is supplied by the caller via initial.replies.
    const replies = Array.isArray(initial.replies) ? initial.replies : [];
    const reply = replies[round];
    if (typeof reply !== 'string' || reply.trim() === '') {
      transcript.push({ round, plan, question, stopped: 'no-reply' });
      break;
    }
    latestMessage = reply;
    round += 1;
    plan = planConsultation({ latestMessage, memory, round }, config);
  }

  return { finalPlan: plan, rounds: round, transcript };
}

/**
 * Render a plan into a compact prompt section text.
 */
export function renderPlanSection(plan) {
  if (plan === null || typeof plan !== 'object') {
    throw new TypeError('renderPlanSection: plan must be an object');
  }
  const lines = [
    `task: ${plan.task}`,
    `needsInquiry: ${plan.needsInquiry}`,
    `stopReason: ${plan.stopReason}`,
    `round: ${plan.round}`,
    `coverage: ${plan.coverage.count} (missing: ${plan.coverage.missing.join(', ') || 'none'})`,
  ];
  if (plan.emergency) lines.push(`emergency: ${plan.emergency}`);
  return lines.join('\n');
}

/**
 * The single non-empty text payload of a claimed user message, or `''` when
 * the message carries no text (for example a tool-result continuation).
 */
function messageText(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return '';
  const texts = [];
  for (const block of content) {
    if (block !== null && typeof block === 'object'
      && block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text);
    }
  }
  return texts.join(' \n ').trim();
}

function resolveConfig(config) {
  const source = config !== null && typeof config === 'object' ? config : {};
  return {
    minCoverage: Number.isInteger(source.minCoverage) && source.minCoverage >= 0
      ? source.minCoverage
      : DEFAULT_MIN_COVERAGE,
    maxRounds: Number.isInteger(source.maxRounds) && source.maxRounds > 0
      ? source.maxRounds
      : DEFAULT_MAX_ROUNDS,
  };
}

/**
 * Register the planner service and the per-turn prompt section.
 *
 * The section text is computed from the plan stored for
 * `context.agent.session`; the plan itself is refreshed on the
 * `agent/inbox/claimed` event, which the loop emits after claiming the user
 * message and before assembling the prompt.
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('apply: ctx is required');
  }
  const plannerConfig = resolveConfig(config);
  /** Per-Session planner state: the plan of the turn plus the prior user texts. */
  const sessions = new WeakMap();

  const planOf = (session) => {
    if (session === null || session === undefined) return null;
    return sessions.get(session)?.plan ?? null;
  };

  const service = {
    config: plannerConfig,
    plan(input) {
      return planConsultation(input, plannerConfig);
    },
    runLoop(initial, nextQuestion) {
      return runInquiryLoop(initial, nextQuestion, plannerConfig);
    },
    render(plan) {
      return renderPlanSection(plan);
    },
    /** Plan computed for the given Session's current turn, or `null`. */
    planFor(session) {
      return planOf(session);
    },
  };
  ctx.provide(SERVICE_KEY, service);

  // Drive the planner from the claimed inbox message of the current turn:
  // the session log is not appended yet when the prompt is assembled.
  ctx.on(INBOX_CLAIMED, (event) => {
    const session = event?.agent?.session;
    if (session === null || session === undefined) return;
    const text = messageText(event?.message);
    if (text === '') return;
    const previous = sessions.get(session);
    const memory = previous === undefined ? [] : previous.memory;
    const plan = planConsultation(
      { latestMessage: text, memory, round: memory.length },
      plannerConfig,
    );
    sessions.set(session, { memory: [...memory, text], plan });
  });

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: SECTION_ORDER,
    interpolate: false,
    text: (context) => {
      const plan = planOf(context?.agent?.session);
      if (plan === null) return NO_PLAN_TEXT;
      const guidance = plan.emergency !== null
        ? 'Stop the routine plan, surface the emergency cue, and tell the user to seek immediate in-person care.'
        : plan.needsInquiry
          ? `Ask one focused question about: ${plan.coverage.missing.slice(0, 2).join(' and ') || 'the missing details'}. Do not answer yet.`
          : 'Answer the current task directly and state that this is not a diagnosis.';
      return `Healthcare planner state for this turn (deterministic routing cues, not a diagnosis):\n${renderPlanSection(plan)}\nGuidance: ${guidance}`;
    },
  });
}

export const name = PLUGIN_NAME;
export const inject = ['systemPrompt'];
export { TASKS, SERVICE_KEY, SECTION_NAME };