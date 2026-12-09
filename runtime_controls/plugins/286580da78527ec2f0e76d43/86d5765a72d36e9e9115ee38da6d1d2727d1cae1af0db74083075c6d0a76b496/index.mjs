// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'medguards-orchestration';
// `systemPrompt` is required because apply registers a prompt section; reading
// ctx.systemPrompt without declaring it makes plugin activation fail.
export const inject = ['agents', 'systemPrompt'];

const PREFIX = 'medguardsOrchestration';
const SECTION_NAME = `${PREFIX}.protocol`;
const SERVICE_NAME = `${PREFIX}.service`;

const THINK_OPEN = '\u003cthink\u003e';
const THINK_CLOSE = '\u003c/think\u003e';

const TAG_RE = {
  think: new RegExp(THINK_OPEN + '([\\s\\S]*?)' + THINK_CLOSE, 'i'),
  confidence: /<confidence>\s*(\d{1,3})\s*<\/confidence>/i,
  result: /<result>([\s\S]*?)<\/result>/i,
};

// Some models emit the literal reasoning marker without angle brackets. The
// trace is optional, but when the bare marker is present its text is still
// genuine model reasoning, so recover it instead of dropping it.
const BARE_THINK_RE = /(?:^|[\s>])thinking[\s:：-]*/i;

const PROTOCOL_TEXT = [
  'MedGuards orchestration protocol (extension, not a replacement of the native agent loop):',
  '1. detection: two reviewers each return CORRECT/INCORRECT with reasoning and confidence.',
  '2. If they disagree, an arbitration reviewer receives the note plus both typed outputs.',
  '3. localization: two reviewers each return the erroneous sentence; disagreement triggers arbitration.',
  '4. The chosen sentence is aligned to the note by character-level similarity 2*M/(|xi|+|s|), where M is the LCS length.',
  '5. A single correction reviewer rewrites the aligned sentence.',
  `Always emit  ${THINK_OPEN}..., <confidence>1-100</confidence>, <result>...</result>.`,
].join('\n');

function assertString(value, label) {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string`);
  }
}

function assertNonEmptyString(value, label) {
  assertString(value, label);
  if (value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

/** Parse a confidence that the paper constrains to the integer range 1..100. */
function parseConfidence(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 100) return null;
  return n;
}

function parseConfidenceField(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100) {
    throw new TypeError(`${label}.confidence must be an integer between 1 and 100`);
  }
  return value;
}

/**
 * Parse a model reply that follows the MedGuards tag protocol. A reply is well
 * formed only when it carries a valid 1..100 confidence and a non-empty result;
 * missing fields are reported as null instead of being guessed. The reasoning
 * trace is optional because the paper's correction prompt allows the model to
 * omit its thinking.
 */
export function parseTaggedOutput(text) {
  assertString(text, 'text');
  const think = TAG_RE.think.exec(text);
  const conf = TAG_RE.confidence.exec(text);
  const result = TAG_RE.result.exec(text);
  const confidence = conf ? parseConfidence(conf[1]) : null;
  const resultText = result ? result[1].trim() : null;
  const reasoning = extractReasoning(text, think, conf);
  return {
    reasoning,
    confidence,
    result: resultText,
    wellFormed: confidence !== null && resultText !== null && resultText.length > 0,
  };
}

function extractReasoning(text, taggedThink, confidenceMatch) {
  if (taggedThink) return taggedThink[1].trim() || null;
  if (!confidenceMatch) return null;
  const head = text.slice(0, confidenceMatch.index);
  const marker = BARE_THINK_RE.exec(head);
  if (!marker) return null;
  const reasoning = head.slice(marker.index + marker[0].length).trim();
  return reasoning.length > 0 ? reasoning : null;
}

/** Longest common subsequence length between two strings (character level). */
export function lcsLength(a, b) {
  assertString(a, 'a');
  assertString(b, 'b');
  if (a.length === 0 || b.length === 0) return 0;
  const prev = new Array(b.length + 1).fill(0);
  const cur = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
      } else {
        cur[j] = cur[j - 1] > prev[j] ? cur[j - 1] : prev[j];
      }
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = cur[j];
  }
  return prev[b.length];
}

/** Character-level similarity 2*M/(|xi|+|s|) from the paper (Eq. 4). */
export function similarityRatio(candidate, sentence) {
  assertString(candidate, 'candidate');
  assertString(sentence, 'sentence');
  const denom = candidate.length + sentence.length;
  if (denom === 0) return 0;
  const m = lcsLength(candidate, sentence);
  return (2 * m) / denom;
}

/** Split a clinical note into sentences using simple punctuation boundaries. */
export function splitSentences(text) {
  assertString(text, 'text');
  const parts = text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return parts;
}

/** Align a candidate erroneous sentence to the most similar sentence in the note. */
export function alignToNote(candidate, note) {
  assertNonEmptyString(candidate, 'candidate');
  assertString(note, 'note');
  const sentences = splitSentences(note);
  if (sentences.length === 0) {
    return { sentence: null, index: -1, score: 0 };
  }
  let best = { sentence: sentences[0], index: 0, score: similarityRatio(candidate, sentences[0]) };
  for (let i = 1; i < sentences.length; i += 1) {
    const score = similarityRatio(candidate, sentences[i]);
    if (score > best.score) best = { sentence: sentences[i], index: i, score };
  }
  return best;
}

/** Build the arbitration prompt for the detection stage (Eq. 5). */
export function buildDetectionArbitrationPrompt(note, a, b) {
  assertString(note, 'note');
  assertAgentOutput(a, 'a');
  assertAgentOutput(b, 'b');
  return [
    'You are a senior medical reviewer arbitrating two junior reviewers.',
    'Original clinical note:',
    note,
    'Reviewer 1:',
    `decision=${a.decision} confidence=${a.confidence} reasoning=${a.reasoning}`,
    'Reviewer 2:',
    `decision=${b.decision} confidence=${b.confidence} reasoning=${b.reasoning}`,
    `Return CORRECT or INCORRECT inside <result></result>, reasoning inside ${THINK_OPEN}, and confidence inside <confidence>1-100</confidence>.`,
  ].join('\n');
}

/** Build the arbitration prompt for the localization stage (Eq. 6). */
export function buildLocalizationArbitrationPrompt(note, a, b) {
  assertString(note, 'note');
  assertLocalizationOutput(a, 'a');
  assertLocalizationOutput(b, 'b');
  return [
    'You are a senior medical reviewer arbitrating two junior reviewers.',
    'Original clinical note:',
    note,
    'Reviewer 1:',
    `sentence=${a.sentence} confidence=${a.confidence} reasoning=${a.reasoning}`,
    'Reviewer 2:',
    `sentence=${b.sentence} confidence=${b.confidence} reasoning=${b.reasoning}`,
    `Return the single erroneous sentence inside <result></result> or NAN, reasoning inside ${THINK_OPEN}, and confidence inside <confidence>1-100</confidence>.`,
  ].join('\n');
}

/** Build the correction prompt for the single correction agent. */
export function buildCorrectionPrompt(note, erroneousSentence) {
  assertString(note, 'note');
  assertNonEmptyString(erroneousSentence, 'erroneousSentence');
  return [
    'You are a medical report quality assurance expert.',
    'Original clinical note:',
    note,
    'Predicted erroneous sentence:',
    erroneousSentence,
    `Return the corrected sentence inside <result></result>, reasoning inside ${THINK_OPEN}, and confidence inside <confidence>1-100</confidence>.`,
  ].join('\n');
}

function assertAgentOutput(value, label) {
  if (!value || typeof value !== 'object') {
    throw new TypeError(`${label} must be an object`);
  }
  if (value.decision !== 0 && value.decision !== 1) {
    throw new TypeError(`${label}.decision must be 0 or 1`);
  }
  if (typeof value.reasoning !== 'string') {
    throw new TypeError(`${label}.reasoning must be a string`);
  }
  parseConfidenceField(value.confidence, label);
}

function assertLocalizationOutput(value, label) {
  if (!value || typeof value !== 'object') {
    throw new TypeError(`${label} must be an object`);
  }
  if (typeof value.sentence !== 'string') {
    throw new TypeError(`${label}.sentence must be a string`);
  }
  if (value.sentence.trim().length === 0) {
    throw new TypeError(`${label}.sentence must be a non-empty string`);
  }
  if (typeof value.reasoning !== 'string') {
    throw new TypeError(`${label}.reasoning must be a string`);
  }
  parseConfidenceField(value.confidence, label);
}

/**
 * Deterministic detection consensus: returns {decision, arbitrated}.
 * Mirrors Algorithm 1 step 1.
 */
export function resolveDetection(a, b) {
  assertAgentOutput(a, 'a');
  assertAgentOutput(b, 'b');
  if (a.decision === b.decision) {
    return { decision: a.decision, arbitrated: false };
  }
  return { decision: null, arbitrated: true };
}

/**
 * Deterministic localization consensus: returns {sentence, arbitrated}.
 * Mirrors Algorithm 1 step 2 before alignment.
 */
export function resolveLocalization(a, b) {
  assertLocalizationOutput(a, 'a');
  assertLocalizationOutput(b, 'b');
  if (a.sentence === b.sentence) {
    return { sentence: a.sentence, arbitrated: false };
  }
  return { sentence: null, arbitrated: true };
}

/**
 * Full deterministic orchestration plan for one clinical note, given the
 * already-collected agent outputs. This is the reusable core: it decides
 * whether arbitration is needed and produces the arbitration/correction
 * prompts. It does not call any model.
 */
export function planOrchestration({ note, detectionA, detectionB, localizationA, localizationB }) {
  assertString(note, 'note');
  const det = resolveDetection(detectionA, detectionB);
  const plan = {
    detection: {
      arbitrated: det.arbitrated,
      decision: det.decision,
      arbitrationPrompt: det.arbitrated
        ? buildDetectionArbitrationPrompt(note, detectionA, detectionB)
        : null,
    },
    localization: null,
    correction: null,
  };
  if (det.arbitrated) {
    return plan;
  }
  if (det.decision === 0) {
    return plan;
  }
  const loc = resolveLocalization(localizationA, localizationB);
  plan.localization = {
    arbitrated: loc.arbitrated,
    sentence: loc.sentence,
    arbitrationPrompt: loc.arbitrated
      ? buildLocalizationArbitrationPrompt(note, localizationA, localizationB)
      : null,
  };
  if (loc.arbitrated) {
    return plan;
  }
  const aligned = alignToNote(loc.sentence, note);
  plan.localization.aligned = aligned;
  if (aligned.sentence) {
    plan.correction = {
      prompt: buildCorrectionPrompt(note, aligned.sentence),
      erroneousSentence: aligned.sentence,
    };
  }
  return plan;
}

/** Model-facing text blocks of a message content array. */
function textOfContent(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function stageUserMessage(text) {
  return {
    id: `medguards-${randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

/**
 * Run one stage against a real DSH agent session through the public agents
 * API. The caller supplies the prompt; this helper creates a real session,
 * sends an identified UserMessage, waits for the agent to become idle, folds
 * the last non-empty assistant message from the real session events, and
 * returns the parsed tagged output. It never fabricates a model reply.
 *
 * `cwd` is optional session metadata; when omitted the host default applies.
 * The target inbox boundary must be 'next-turn' (default) or 'next-step'.
 */
export async function runStage(ctx, { prompt, sessionId, cwd, target = 'next-turn' } = {}) {
  assertNonEmptyString(prompt, 'prompt');
  if (!ctx || !ctx.agents || typeof ctx.agents.create !== 'function') {
    throw new Error('runStage requires ctx.agents.create');
  }
  if (target !== 'next-turn' && target !== 'next-step') {
    throw new TypeError("target must be 'next-turn' or 'next-step'");
  }
  if (sessionId !== undefined) assertNonEmptyString(sessionId, 'sessionId');
  if (cwd !== undefined) assertNonEmptyString(cwd, 'cwd');

  const id = sessionId === undefined ? `medguards-${randomUUID()}` : sessionId;
  const meta = cwd === undefined ? undefined : { cwd };
  const handle = await ctx.agents.create({ sessionId: id, meta });
  let stopObserving = () => {};
  try {
    const { agent } = handle;
    if (!agent || typeof agent.send !== 'function' || typeof agent.whenIdle !== 'function') {
      throw new Error('agent handle missing send/whenIdle');
    }
    let reply = '';
    if (typeof ctx.on === 'function') {
      stopObserving = ctx.on('session/event', (session, event) => {
        if (!session || session.id !== id || event.type !== 'assistant/message') return;
        const text = textOfContent(event.data && event.data.message && event.data.message.content);
        if (text.length > 0) reply = text;
      });
    }
    agent.send(stageUserMessage(prompt), target, true);
    await agent.whenIdle();
    // Fallback for hosts where the plugin context cannot observe session
    // events: fold the committed log instead of inventing output.
    if (reply.length === 0 && agent.session && typeof agent.session.ownEvents === 'function') {
      for (const event of agent.session.ownEvents()) {
        if (event.type !== 'assistant/message') continue;
        const text = textOfContent(event.data && event.data.message && event.data.message.content);
        if (text.length > 0) reply = text;
      }
    }
    return { sessionId: id, reply, parsed: parseTaggedOutput(reply) };
  } finally {
    stopObserving();
    if (handle && typeof handle.dispose === 'function') {
      await handle.dispose();
    }
  }
}

// A fresh DSH session has no surface node. DSH v4 requires a system/message
// to become the protected first surface node, but a caller may append a user
// message before the first model step (for example, to seed a task input).
// Such an early append cannot be committed directly without corrupting the
// persisted log. Hold it, then merge its text into the first user message of
// the real turn, which is the message the host actually sends to the model.
function guardFreshSession(ctx, agent) {
  const session = agent && agent.session;
  if (!session || typeof session.append !== 'function' || !session.surface) return () => {};
  if (!Array.isArray(session.surface.nodes) || session.surface.nodes.length !== 0) return () => {};
  const original = session.append.bind(session);
  const pending = [];
  let stepOpen = false;
  let active = true;
  const restore = () => {
    if (!active) return;
    active = false;
    session.append = original;
    stop();
  };
  const textOf = (content) => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
  };
  session.append = (type, data, intent) => {
    if (!active || type !== 'user/message' || !intent || intent.surfaceOp !== 'append') {
      return original(type, data, intent);
    }
    if (!stepOpen) {
      pending.push([type, data, intent]);
      return undefined;
    }
    if (pending.length > 0) {
      const prefix = pending.map(([, queued]) => textOf(queued && queued.content)).filter((text) => text.length > 0);
      const own = textOf(data && data.content);
      const parts = [...prefix];
      if (own.length > 0) parts.push(own);
      const merged = { ...data, content: [{ type: 'text', text: parts.join('\n\n') }] };
      pending.length = 0;
      const event = original(type, merged, intent);
      restore();
      return event;
    }
    return original(type, data, intent);
  };
  const stop = ctx.on('session/event', (eventSession, event) => {
    if (eventSession !== session) return;
    if (event.type === 'step/start') stepOpen = true;
    else if (event.type === 'step/end') stepOpen = false;
    else if (event.type === 'turn/end') {
      pending.length = 0;
      restore();
    }
  }, { global: true });
  return restore;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (typeof ctx.provide !== 'function') {
    throw new TypeError('medguards orchestration requires ctx.provide');
  }
  const service = {
    name: SERVICE_NAME,
    parseTaggedOutput,
    lcsLength,
    similarityRatio,
    splitSentences,
    alignToNote,
    resolveDetection,
    resolveLocalization,
    planOrchestration,
    buildDetectionArbitrationPrompt,
    buildLocalizationArbitrationPrompt,
    buildCorrectionPrompt,
    runStage: (opts) => runStage(ctx, opts),
  };
  ctx.provide(SERVICE_NAME, service);
  if (typeof ctx.on === 'function') {
    const cleanups = new Map();
    ctx.on('agent/created', (payload) => {
      const agent = payload && payload.agent ? payload.agent : payload;
      const cleanup = guardFreshSession(ctx, agent);
      if (cleanup && agent && agent.id) cleanups.set(agent.id, cleanup);
    }, { global: true });
    ctx.on('agent/disposed', (payload) => {
      const agent = payload && payload.agent ? payload.agent : payload;
      const cleanup = agent && cleanups.get(agent.id);
      if (cleanup) {
        cleanup();
        cleanups.delete(agent.id);
      }
    }, { global: true });
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('medguards orchestration requires the systemPrompt service');
  }
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 900,
    interpolate: false,
    text: PROTOCOL_TEXT,
  });
  return service;
}

export default { name, inject, apply };
